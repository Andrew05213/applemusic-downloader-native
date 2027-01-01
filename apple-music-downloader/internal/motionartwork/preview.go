package motionartwork

import (
	"context"
	"io"
	"net/http"
)

const maxPreview = 12 << 20

// Preview is a bounded, silent video for the desktop UI, independent of the
// user's export resolution and destination. No temporary files are created.
func Preview(ctx context.Context, client *http.Client, source string) ([]byte, error) {
	var out previewBuffer
	if err := download(ctx, client, source, 1080, &out, maxPreview); err != nil {
		return nil, err
	}
	return out.data, nil
}

// The muxer rewrites its fixed-size header before seeking to the end.
type previewBuffer struct {
	data []byte
	pos  int
}

func (b *previewBuffer) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
	case io.SeekCurrent:
		offset += int64(b.pos)
	case io.SeekEnd:
		offset += int64(len(b.data))
	default:
		return 0, ErrUnsupported
	}
	if offset < 0 || offset > int64(len(b.data)) {
		return 0, ErrUnsupported
	}
	b.pos = int(offset)
	return offset, nil
}

func (b *previewBuffer) Write(p []byte) (int, error) {
	if len(p) > maxPreview-b.pos {
		return 0, ErrTooLarge
	}
	n := copy(b.data[b.pos:], p)
	b.data = append(b.data, p[n:]...)
	b.pos += len(p)
	return len(p), nil
}
