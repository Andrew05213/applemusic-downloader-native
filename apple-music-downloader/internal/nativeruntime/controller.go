package nativeruntime

import (
	"context"
	"errors"
	"io"
	"net"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/Andrew05213/applemusic_downloader/internal/guestclient"
	"github.com/Andrew05213/applemusic_downloader/internal/musicdns"
	"github.com/Andrew05213/applemusic_downloader/internal/nativeauth"
	"github.com/Andrew05213/applemusic_downloader/internal/wrapperlite"
)

type State struct {
	BundleVerifyMS      int64           `json:"bundleVerifyMs"`
	StatePrepareMS      int64           `json:"statePrepareMs"`
	GuestBootMS         int64           `json:"guestBootMs"`
	Runtime             string          `json:"runtime"`
	Phase               string          `json:"phase"`
	Stage               string          `json:"stage,omitempty"`
	Code                string          `json:"code,omitempty"`
	ProcessExitCode     *uint32         `json:"processExitCode,omitempty"`
	GuestBootEvent      string          `json:"guestBootEvent,omitempty"`
	GuestMachine        string          `json:"guestMachine,omitempty"`
	Regions             []string        `json:"regions"`
	SessionVerified     bool            `json:"sessionVerified"`
	AuthState           string          `json:"authState,omitempty"`
	GracefulStop        bool            `json:"gracefulStop,omitempty"`
	Accelerator         qemuAccelerator `json:"accelerator,omitempty"`
	AcceleratorFallback string          `json:"acceleratorFallback,omitempty"`
}

type statusProbe interface {
	Status(context.Context) (wrapperlite.Status, error)
}

type Controller struct {
	opMu                                       sync.Mutex
	mu                                         sync.Mutex
	manifestPath, stateDir                     string
	port                                       int
	probe                                      statusProbe
	start                                      func(Command) (Process, error)
	supportsWHPX                               func() bool
	supportsHVF                                bool
	prepareTimeout, readyTimeout, pollInterval time.Duration
	hardwareReadyTimeout                       time.Duration
	state                                      State
	process                                    Process
	agent                                      *guestclient.Client
	lease                                      io.Closer
	musicDNS                                   io.Closer
	cancel                                     context.CancelFunc
	generation                                 uint64
	stopEpoch                                  uint64
	requireControl                             bool
}

func NewController(manifestPath, stateDir string, port int) *Controller {
	probe, _ := wrapperlite.NewClient(port)
	return &Controller{manifestPath: manifestPath, stateDir: stateDir, port: port, probe: probe, start: startProcess, prepareTimeout: 90 * time.Second, readyTimeout: 60 * time.Second, pollInterval: 100 * time.Millisecond,
		supportsWHPX: hostSupportsWHPX, supportsHVF: runtime.GOOS == "darwin" && runtime.GOARCH == "arm64", hardwareReadyTimeout: 20 * time.Second,
		state: State{Runtime: "native-lite", Phase: "stopped", Regions: []string{}}}
}

// Desktop clients never accept the retired unauthenticated guest protocol,
// including if the manifest changes between metadata inspection and startup.
func NewDesktopController(manifestPath, stateDir string, port int) *Controller {
	c := NewController(manifestPath, stateDir, port)
	c.requireControl = true
	return c
}

func (c *Controller) Snapshot() State {
	c.mu.Lock()
	defer c.mu.Unlock()
	state := c.state
	state.Regions = append([]string{}, state.Regions...)
	if state.ProcessExitCode != nil {
		code := *state.ProcessExitCode
		state.ProcessExitCode = &code
	}
	return state
}

func (c *Controller) Check(ctx context.Context) error {
	_, err := LoadBundle(ctx, c.manifestPath)
	return err
}

func (c *Controller) Start(parent context.Context) (result error) {
	c.mu.Lock()
	stopEpoch := c.stopEpoch
	c.mu.Unlock()
	c.opMu.Lock()
	defer c.opMu.Unlock()
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	c.mu.Lock()
	if c.stopEpoch != stopEpoch {
		c.mu.Unlock()
		return ErrCancelled
	}
	if c.state.Phase == "ready" {
		c.mu.Unlock()
		return nil
	}
	c.generation++
	generation := c.generation
	c.cancel = cancel
	stage := "runtime_port"
	c.state = State{Runtime: "native-lite", Phase: "starting", Stage: stage, Regions: []string{}}
	c.mu.Unlock()
	setStage := func(next string) {
		stage = next
		c.mu.Lock()
		c.state.Stage = next
		c.mu.Unlock()
	}
	prepare, finishPrepare := context.WithTimeout(ctx, c.prepareTimeout)
	defer finishPrepare()
	var process Process
	var lease io.Closer
	var dnsBridge io.Closer
	var dnsPort int
	var agent *guestclient.Client
	var accelerator qemuAccelerator
	var fallback string
	defer func() {
		if result != nil {
			if stage != "runtime_boot" && errors.Is(result, ErrCancelled) && errors.Is(prepare.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
				result = ErrPrepareTimeout
			}
			var exitCode *uint32
			if errors.Is(result, ErrGuestExited) {
				exitCode = processExitCode(process)
			}
			if process != nil {
				_ = process.Stop()
			}
			if dnsBridge != nil {
				_ = dnsBridge.Close()
			}
			if lease != nil {
				_ = lease.Close()
			}
			if agent != nil {
				agent.Close()
			}
			c.mu.Lock()
			c.cancel = nil
			c.state = State{Runtime: "native-lite", Phase: "failed", Stage: stage, Code: result.Error(), ProcessExitCode: exitCode, GuestBootEvent: processBootEvent(process), GuestMachine: processGuestMachine(process), Regions: []string{}, Accelerator: accelerator, AcceleratorFallback: fallback}
			c.mu.Unlock()
		}
	}()
	if c.port < 1 || c.port > 65535 || c.probe == nil {
		return wrapperlite.ErrInvalidPort
	}
	// Never accept a pre-existing Lite (or another app's status endpoint) as
	// readiness of the guest we are about to launch.
	checkPort := func() error {
		listener, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(c.port))
		if err != nil {
			return ErrPortInUse
		}
		_ = listener.Close()
		return nil
	}
	if err := checkPort(); err != nil {
		return err
	}
	setStage("runtime_bundle")
	verifyStart := time.Now()
	bundle, err := LoadBundle(prepare, c.manifestPath)
	if err != nil {
		return err
	}
	if c.requireControl && bundle.ControlProtocol != 1 {
		return ErrBundleInvalid
	}
	if prepare.Err() != nil {
		return ErrCancelled
	}
	setStage("runtime_state")
	stateStart := time.Now()
	lease, err = prepareState(prepare, bundle, c.stateDir)
	if err != nil {
		return err
	}
	if err := prepareRuntimeInputs(prepare, bundle, c.stateDir); err != nil {
		return err
	}
	prepareAgent := func() (statusProbe, error) {
		if bundle.ControlProtocol != 1 {
			return c.probe, nil
		}
		capability, err := prepareBootCapability(c.stateDir)
		if err != nil {
			return nil, err
		}
		agent, err = guestclient.New(c.port, capability)
		if err != nil {
			return nil, ErrBundleInvalid
		}
		if runtime.GOOS == "windows" && !bundle.Isolated {
			// Optional: the original resolver remains usable if loopback bind fails.
			dnsPort, dnsBridge, _ = musicdns.Listen(capability)
			if dnsPort == c.port {
				_ = dnsBridge.Close()
				dnsPort, dnsBridge = 0, nil
			}
		}
		return agent, nil
	}
	probe, err := prepareAgent()
	if err != nil {
		return err
	}
	if prepare.Err() != nil {
		return ErrCancelled
	}
	finishPrepare()
	setStage("runtime_boot")
	bootStart := time.Now()
	preferred := acceleratorTCG
	if bundle.GuestArch == "arm64" && c.supportsHVF {
		preferred = acceleratorHVF
	} else if bundle.GuestArch == "" && c.supportsWHPX() {
		preferred = acceleratorWHPX
	}
	for next := preferred; ; next = acceleratorTCG {
		if ctx.Err() != nil {
			return ErrCancelled
		}
		accelerator = next
		c.mu.Lock()
		c.state.Accelerator = accelerator
		c.state.AcceleratorFallback = fallback
		c.mu.Unlock()
		timeout := c.readyTimeout
		if accelerator != acceleratorTCG {
			timeout = min(timeout, c.hardwareReadyTimeout)
		}
		var status wrapperlite.Status
		process, err = c.start(bundle.command(c.stateDir, c.port, dnsPort, accelerator))
		if err != nil {
			err = ErrProcessStart
		} else {
			status, err = c.waitForGuest(ctx, process, probe, timeout, bundle.GuestArch)
		}
		if ctx.Err() != nil {
			return ErrCancelled
		}
		if err == nil {
			c.mu.Lock()
			if ctx.Err() != nil || c.stopEpoch != stopEpoch {
				c.mu.Unlock()
				return ErrCancelled
			}
			c.process = process
			c.agent = agent
			c.lease = lease
			c.musicDNS = dnsBridge
			c.cancel = nil
			c.state = State{Runtime: "native-lite", Phase: "ready", Regions: append([]string{}, status.Regions...), GuestMachine: processGuestMachine(process), Accelerator: accelerator, AcceleratorFallback: fallback}
			c.state.BundleVerifyMS = stateStart.Sub(verifyStart).Milliseconds()
			c.state.StatePrepareMS = bootStart.Sub(stateStart).Milliseconds()
			c.state.GuestBootMS = time.Since(bootStart).Milliseconds()
			c.mu.Unlock()
			go c.watch(process, generation)
			return nil
		}
		if accelerator == acceleratorTCG || errors.Is(err, ErrCancelled) || errors.Is(err, ErrBundleIdentity) {
			return err
		}
		fallback = err.Error()
		if process != nil {
			// Keep the same state lease throughout. Never have two guests on
			// the same disk, even if stopping the first one fails.
			if stopErr := process.Stop(); stopErr != nil {
				return err
			}
			select {
			case <-process.Done():
			default:
				return err
			}
			process = nil
		}
		if ctx.Err() != nil {
			return ErrCancelled
		}
		if agent != nil {
			agent.Close()
			agent = nil
		}
		if dnsBridge != nil {
			if closeErr := dnsBridge.Close(); closeErr != nil {
				return err
			}
			dnsPort, dnsBridge = 0, nil
		}
		setStage("runtime_port")
		if err := checkPort(); err != nil {
			return err
		}
		setStage("runtime_state")
		// Do not reuse the first guest's HTTP connections or boot capability.
		probe, err = prepareAgent()
		if err != nil {
			return err
		}
		setStage("runtime_boot")
	}
}

func (c *Controller) waitForGuest(ctx context.Context, process Process, probe statusProbe, timeout time.Duration, guestArch string) (wrapperlite.Status, error) {
	boot, finishBoot := context.WithTimeout(ctx, timeout)
	defer finishBoot()
	for {
		select {
		case <-process.Done():
			return wrapperlite.Status{}, ErrGuestExited
		default:
		}
		attempt, cancelAttempt := context.WithTimeout(boot, 2*time.Second)
		status, err := probe.Status(attempt)
		cancelAttempt()
		if boot.Err() != nil {
			if ctx.Err() != nil {
				return wrapperlite.Status{}, ErrCancelled
			}
			return wrapperlite.Status{}, ErrGuestNotReady
		}
		machine := processGuestMachine(process)
		if guestArch == "arm64" && machine != "" && machine != "aarch64" {
			return wrapperlite.Status{}, ErrBundleIdentity
		}
		if err == nil && (guestArch != "arm64" || machine == "aarch64") {
			select {
			case <-process.Done():
				return wrapperlite.Status{}, ErrGuestExited
			default:
			}
			return status, nil
		}
		timer := time.NewTimer(c.pollInterval)
		select {
		case <-process.Done():
			timer.Stop()
			return wrapperlite.Status{}, ErrGuestExited
		case <-boot.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return wrapperlite.Status{}, ErrCancelled
			}
			return wrapperlite.Status{}, ErrGuestNotReady
		case <-timer.C:
		}
	}
}

func (c *Controller) watch(process Process, generation uint64) {
	<-process.Done()
	c.mu.Lock()
	if c.generation != generation {
		c.mu.Unlock()
		return
	}
	lease := c.lease
	if lease != nil {
		_ = lease.Close()
	}
	c.process = nil
	if c.agent != nil {
		c.agent.Close()
		c.agent = nil
	}
	c.lease = nil
	if c.musicDNS != nil {
		_ = c.musicDNS.Close()
		c.musicDNS = nil
	}
	c.state = State{Runtime: "native-lite", Phase: "failed", Stage: "runtime_boot", Code: ErrGuestExited.Error(), ProcessExitCode: processExitCode(process), GuestBootEvent: processBootEvent(process), GuestMachine: processGuestMachine(process), Regions: []string{}, Accelerator: c.state.Accelerator, AcceleratorFallback: c.state.AcceleratorFallback}
	c.mu.Unlock()
}

func (c *Controller) Stop() error {
	c.mu.Lock()
	c.stopEpoch++
	if c.cancel != nil {
		c.cancel()
	}
	c.mu.Unlock()
	c.opMu.Lock()
	defer c.opMu.Unlock()
	c.mu.Lock()
	c.generation++
	process, lease, agent, dnsBridge := c.process, c.lease, c.agent, c.musicDNS
	c.process = nil
	c.agent = nil
	c.lease = nil
	c.musicDNS = nil
	c.cancel = nil
	c.state = State{Runtime: "native-lite", Phase: "stopping", Regions: []string{}}
	c.mu.Unlock()
	var err error
	graceful := false
	if process != nil {
		if agent != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			if agent.Shutdown(ctx) == nil {
				select {
				case <-process.Done():
					graceful = process.Err() == nil
				case <-ctx.Done():
				}
			}
			cancel()
			agent.Close()
		}
		err = process.Stop()
	}
	if lease != nil {
		_ = lease.Close()
	}
	if dnsBridge != nil {
		_ = dnsBridge.Close()
	}
	c.mu.Lock()
	c.state = State{Runtime: "native-lite", Phase: "stopped", Regions: []string{}, GracefulStop: graceful}
	c.mu.Unlock()
	return err
}

func (c *Controller) Agent() (*guestclient.Client, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state.Phase != "ready" {
		return nil, ErrGuestNotReady
	}
	if c.agent == nil {
		return nil, ErrBundleInvalid
	}
	return c.agent, nil
}
func (c *Controller) Session(ctx context.Context) (nativeauth.Snapshot, error) {
	agent, err := c.Agent()
	if err != nil {
		return nativeauth.Snapshot{}, err
	}
	state, err := agent.Session(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.agent != agent || c.state.Phase != "ready" {
		return nativeauth.Snapshot{}, ErrGuestExited
	}
	c.state.SessionVerified = err == nil && state.State == "authenticated"
	c.state.AuthState = state.State
	c.state.Regions = []string{}
	if c.state.SessionVerified {
		c.state.Regions = []string{state.Region}
	}
	return state, err
}

func (c *Controller) Login(ctx context.Context, input nativeauth.Credentials) (nativeauth.Snapshot, error) {
	agent, err := c.Agent()
	if err != nil {
		return nativeauth.Snapshot{}, err
	}
	return agent.Login(ctx, input)
}
func (c *Controller) SubmitCode(ctx context.Context, code string) (nativeauth.Snapshot, error) {
	agent, err := c.Agent()
	if err != nil {
		return nativeauth.Snapshot{}, err
	}
	return agent.Code(ctx, code)
}
func (c *Controller) Interaction(ctx context.Context) (*nativeauth.Interaction, error) {
	agent, err := c.Agent()
	if err != nil {
		return nil, err
	}
	return agent.Interaction(ctx)
}
func (c *Controller) SubmitInteraction(ctx context.Context, input nativeauth.InteractionAnswer) error {
	agent, err := c.Agent()
	if err != nil {
		return err
	}
	return agent.SubmitInteraction(ctx, input)
}
func (c *Controller) RecheckSession(ctx context.Context) (nativeauth.Snapshot, error) {
	agent, err := c.Agent()
	if err != nil {
		return nativeauth.Snapshot{}, err
	}
	return agent.Recheck(ctx)
}
func (c *Controller) SignOut(ctx context.Context) (nativeauth.Snapshot, error) {
	agent, err := c.Agent()
	if err != nil {
		return nativeauth.Snapshot{}, err
	}
	return agent.SignOut(ctx)
}
func (c *Controller) CancelLogin(ctx context.Context) (nativeauth.Snapshot, error) {
	agent, err := c.Agent()
	if err != nil {
		return nativeauth.Snapshot{}, err
	}
	return agent.Cancel(ctx)
}
