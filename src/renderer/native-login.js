'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const motion = window.nativeMotion;
  const accountInput=window.nativeAccountInput.attach($('login-email'));
  window.nativeLoginAccount=accountInput;
  let state = 'checking'; let pending = false;
  const messages = { checking: '正在恢复并验证已有会话…', needs_login: '使用 Apple 账户继续', authenticating: '正在登录，请稍候…', needs_2fa: '请输入本次登录的六位验证码', authenticated: '登录成功', unverified: '暂时无法验证已有会话，请先重试', runtime_unavailable: '本机服务暂不可用，请重试' };
  messages.needs_interaction='请完成下方 Apple 账户验证提示';
  const stageMessages={device_login:'正在验证 Apple 账户…',device_code:'正在验证设备验证码…',music_service_start:'正在启动 Music 服务…',music_tokens:'正在获取 Music 会话…',music_storefront:'正在校验 Music 会话…'};
  const runtimeErrors = {
    native_service_version_mismatch:'界面与本机服务版本不一致。请退出后用同一安装包重新安装。',
    native_service_timeout:'本机服务初始化超时。请导出诊断后重试。',
    native_service_closed:'本机服务已退出。请查看系统拦截记录，或导出诊断后重试。',
    native_service_unavailable:'无法启动本机服务。请检查安装是否完整及系统拦截记录。',
    native_service_protocol_invalid:'本机服务启动回执无效。请导出诊断或重新安装。',
    native_bundle_missing:'运行组件缺失。请检查安装是否完整及系统拦截记录。',
    native_bundle_invalid:'运行组件版本或结构无效。请用同一安装包重新安装。',
    native_bundle_identity_mismatch:'运行组件完整性校验失败。请导出诊断，不要删除会话。',
    native_directory_unavailable:'无法访问应用数据目录。请检查该目录的可用性和权限。',
    native_job_store_unavailable:'无法打开或初始化下载任务数据库。请导出诊断，不要删除任务记录。',
    native_queue_unavailable:'下载任务队列初始化失败。请导出诊断。',
    native_queue_in_use:'下载任务队列正被另一个服务占用。请完全退出软件后重试。',
    native_state_invalid:'无法读取或准备本机运行数据，数据盘可能损坏或存在冲突。请导出诊断，不要删除或改名数据盘。',
    native_state_in_use:'本机运行数据无法加锁，可能被其他进程占用。请完全退出软件后重试。',
    native_runtime_prepare_timeout:'准备运行文件超时。请检查磁盘是否可用，并导出诊断。',
    native_guest_not_ready:'运行组件启动后未及时就绪。请导出诊断后重试。',
    native_guest_exited:'运行组件意外退出。请导出诊断。',
    native_process_start_failed:'无法启动运行组件。请检查安装是否完整及系统拦截记录。',
    native_port_in_use:'运行组件的本地端口不可用。请重试启动本机服务。',
    native_api_unavailable:'本机服务无法建立本地连接。请导出诊断。',
    native_api_connection_failed:'无法连接本机服务。请导出诊断后重试。',
    native_api_timeout:'本机服务响应超时。请导出诊断后重试。',
    native_api_response_invalid:'本机服务返回了无效的状态。请导出诊断。',
  };
  const errors = {
    native_login_failed:'登录未完成，请导出诊断后重试。',native_auth_cancelled:'本次登录已取消。',native_auth_required:'请先完成登录。',native_session_unverified:'暂时无法确认 Music 会话，请重试。',native_auth_busy:'正在处理登录，请稍候。',native_auth_input_invalid:'登录信息格式不正确。',
    native_login_process_start_failed:'原生登录进程无法启动。请导出诊断。',
    native_login_process_exited:'原生登录进程异常退出。请导出诊断。',
    native_login_process_signalled:'原生登录进程被中止。请导出诊断。',
    native_login_protocol_failed:'原生登录进程通信失败。请导出诊断。',
    native_login_process_timeout:'原生登录未在时限内完成。请导出诊断。',
    native_login_store_no_response:'原生登录未取得账号验证响应。请导出诊断。',
    native_login_store_response_failed:'原生账号验证未通过。请导出诊断；这不一定是密码错误。',
    native_login_store_bridge_failed:'原生账号验证组件初始化失败。请导出诊断。',
    native_login_input_invalid:'原生登录组件未接受本次输入。请导出诊断。',
    native_phone_invalid:'请填写完整国际号码，如 +447700900123。',
    native_login_interaction_timeout:'验证提示已超时，请重新登录。',
    native_login_interaction_unavailable:'验证交互通道不可用，请重新登录或导出诊断。',
    native_login_interaction_unsupported:'Apple 要求的此步骤暂不支持在原生窗口完成，请查看提示说明。',
    native_login_internal_error:'原生认证组件发生异常，请导出诊断。',
    native_login_token_cache_failed:'账号认证完成，但获取或保存 Music 会话失败，请导出诊断。',
    native_music_developer_rejected:'目录授权被拒绝（401），不是设备验证码错误；请重新验证会话或导出诊断。',
    native_music_user_rejected:'Music 用户会话被拒绝（403）；请重新登录或导出诊断，不代表设备验证码错误。',
    native_music_rate_limited:'Music 请求过于频繁（429），请稍后重新验证会话。',
    native_music_upstream_failed:'Music 服务暂不可用，请稍后重试。',
    native_music_http_failed:'Music 会话校验请求被拒绝，请导出诊断。',
    native_music_response_invalid:'Music 会话响应格式异常，请导出诊断。',
    native_network_dns_failed:'暂时无法验证 Music 会话：无法解析服务地址。请检查网络后重新验证，无需重新登录。',
    native_network_timeout:'Music 会话校验超时，请稍后重试。',
    native_tls_certificate_invalid:'Music 连接证书校验失败，请导出诊断。',
    native_network_connection_failed:'无法连接 Music 服务，请检查网络后重试。',
  };
  function tokenFailureMessage(detail) {
    if (!detail) return '';
    const {stage,reason,httpStatus}=detail;
    let cause='';
    if(stage==='storefront'&&reason==='storefront_fetch_failed')cause='未能获取 Apple 账号的商店地区';
    if(stage==='developer_token'&&reason==='developer_token_fetch_failed')cause='未能获取 Music 开发者令牌';
    if(stage==='music_user_token'&&reason==='music_user_token_fetch_failed')cause='未能获取 Music User Token';
    if(stage==='music_token_fallback'&&['cache_read_failed','cache_invalid'].includes(reason))cause='未能获取 Music User Token，且本地缓存不可用';
    const names=new Map([['storefront_file','商店地区缓存'],['developer_token_file','开发者令牌缓存'],['music_token_file','Music User Token 缓存'],['token_cache_json','Music 会话缓存']]);
    const name=names.get(stage);
    if(name&&reason==='cache_read_failed')cause='无法读取'+name;
    if(name&&reason==='cache_invalid')cause=name+'为空或无效';
    if(name&&reason==='cache_write_failed')cause='无法写入'+name;
    if(name&&reason==='cache_replace_failed')cause='无法替换'+name+'文件';
    if(!cause)return '';
    const status=Number.isInteger(httpStatus)&&httpStatus>=400&&httpStatus<=599?'（HTTP '+httpStatus+'）':'';
    return '账号认证后，'+cause+status+'。请导出诊断。';
  }
  function failure(error) {
    const message = String(error?.message || '');
    if (message.includes('native_runtime_isolated')) return '当前资源包仅供离线验证，不能登录。请使用启用网络的原生资源包。';
    for (const code of Object.keys(errors)) if (message.includes(code)) return errors[code];
    return '暂未完成登录，请检查状态后重试。';
  }
  function controls() {
    $('login-recheck').disabled = pending || ['authenticating','needs_interaction','needs_2fa','checking'].includes(state);
    $('login-recheck').textContent = state === 'runtime_unavailable' ? '重试本机服务' : '重新验证会话';
    const codeReady = state === 'needs_2fa';
    $('login-submit').hidden = state !== 'needs_login' && !codeReady;
    $('login-submit').disabled = pending;
    $('login-submit').textContent = codeReady ? '验证' : '登录';
  }
  function render(value) {
    const previous = state;
    // A stale retired challenge is not a device-code challenge.
    if(value?.factor!=null)value={state:'needs_login',code:'native_login_failed',diagnostics:value.diagnostics};
    state = messages[value?.state] ? value.state : 'runtime_unavailable';
    $('login-status').textContent = ['authenticating','checking'].includes(state)?stageMessages[value?.stage]||messages[state]:messages[state];
    const lastFailure=['needs_login','unverified'].includes(state)?value?.diagnostics?.lastFailure:undefined;
    const currentCode=value?.code;
    // Show the actual boundary failure rather than its generic provider wrapper.
    // An older failure must not replace an error from another stage.
    const leafIsCurrent=lastFailure&&lastFailure.stage===value?.stage&&['native_gsa_provider_unavailable','native_login_failed','native_session_unverified','native_auth_required'].includes(currentCode);
    const errorCode=leafIsCurrent?lastFailure.code:currentCode||lastFailure?.code;
    const tokenDetail=errorCode==='native_login_token_cache_failed'&&state==='needs_login'&&value?.stage==='device_login'&&
      lastFailure?.stage==='device_login'&&lastFailure?.code===errorCode&&(leafIsCurrent||currentCode===errorCode)
      ? tokenFailureMessage(lastFailure.tokenDiagnostic) : '';
    $('login-error').textContent = state === 'runtime_unavailable' ? runtimeErrors[currentCode] || '' : tokenDetail || errors[errorCode] || '';
    if (state === 'runtime_unavailable' && value?.arm64Migration === 'guest_failed') {
      $('login-error').textContent += ' 这台 ARM64 电脑正在仿真运行 x64 版。请返回主窗口查看 ARM64 迁移步骤。';
    }
    motion?.feedback($('login-error'),$('login-error').textContent);
    const codeReady = state === 'needs_2fa';
    $('account-fields').hidden = state !== 'needs_login'; $('code-field').hidden = !codeReady;
    $('login-email').required = $('login-password').required = state === 'needs_login'; $('login-code').required = codeReady;
    $('two-factor-help').hidden = !codeReady;
    if (!codeReady) $('two-factor-help').open = false;
    if (codeReady && previous !== 'needs_2fa') $('login-code').focus();
    if(previous!==state)motion?.enter(codeReady?$('code-field'):$('account-fields'),'panel');
    controls();
  }
  window.nativeDesktop.onSession(render);
  window.nativeDesktop.getState().then(render).catch(() => render({ state: 'runtime_unavailable' }));
  $('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || (state !== 'needs_login' && state !== 'needs_2fa')) return;
    pending = true; $('login-error').textContent = ''; motion?.feedback($('login-error'),''); controls();
    try {
      let next;
      if (state === 'needs_login') {const account=accountInput.read();$('login-email').value=account;accountInput.refresh();next = await window.nativeDesktop.login({ appleEmail: account, applePassword: $('login-password').value });}
      else next = await window.nativeDesktop.submitCode($('login-code').value);
      render(next);
    } catch (error) { $('login-error').textContent = failure(error);motion?.feedback($('login-error'),$('login-error').textContent); }
    finally { $('login-password').value = ''; $('login-code').value = ''; pending = false; controls(); }
  });
  $('login-recheck').addEventListener('click', async () => {
    if (pending) return;
    pending = true; controls();
    $('login-error').textContent = ''; motion?.feedback($('login-error'),'');
    try { render(await window.nativeDesktop.recheck()); }
    catch {
      render(await window.nativeDesktop.getState().catch(() => ({state:'runtime_unavailable'})));
      if (state !== 'runtime_unavailable') $('login-error').textContent = '暂时无法重新验证会话，请稍后重试。';
    } finally { pending = false; controls(); }
  });
  $('login-cancel').addEventListener('click', () => window.nativeDesktop.cancelLogin().catch(() => {}));
  motion?.enter(document.querySelector('.login-content'),'panel');
})();
