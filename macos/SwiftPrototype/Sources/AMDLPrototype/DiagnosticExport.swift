import Foundation

// Only fixed vocabulary and numeric observations may leave the local client.
enum ReportField {
    static func allow(_ raw: String?, _ options: String) -> String {
        guard let raw, options.split(whereSeparator: { $0.isWhitespace }).contains(Substring(raw)) else { return "unknown" }
        return raw
    }
    static let stages = """
        restore_session login_start stop_lite device_login device_code gsa_provider
        gsa_prepare adi_helper_start adi_initialize adi_status adi_lookup adi_provision_start
        adi_provision_sdk_start adi_provision_finish adi_provision_sdk_finish adi_state_save adi_otp gsa_authenticate
        phone_list sms_wait_phone sms_send sms_wait_code sms_verify gsa_resume
        store_credentials lite_bind music_service_start music_tokens music_storefront login_complete
        login_cancel desktop_login_submit desktop_sms_send desktop_sms_code desktop_service desktop_recheck
        desktop_code diagnostics
        runtime_port runtime_bundle runtime_state runtime_boot
        """
    static let boot = """
        init_start modules_ready network_ready state_mounted service_start dev_mount_failed
        proc_mount_failed sys_mount_failed run_mount_failed module_load_failed loopback_failed network_device_missing
        network_address_failed network_route_failed state_device_missing data_mount_failed ca_bundle_missing control_capability_missing
        control_capability_copy_failed control_capability_permissions_failed service_exited
        """
    static let runtimeCodes = """
        native_guest_exited native_guest_not_ready native_guest_start_failed native_guest_timeout
        native_runtime_unavailable native_runtime_busy native_runtime_timeout native_bundle_identity_mismatch
        native_bundle_missing native_bundle_invalid native_state_invalid native_state_in_use native_port_in_use
        native_operation_cancelled native_runtime_prepare_timeout native_process_start_failed
        """
    static func json<T: Encodable>(_ value: T) throws -> Any {
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
    }
}

struct SessionStep: Codable, Equatable {
    let at: Int64
    let stage, outcome: String
    let attempt, seq, httpStatus: Int?
    let reason: DiagnosticReason?

    init(_ event: SessionDiagnostics.Failure) {
        at = event.at ?? 0
        stage = ReportField.allow(event.stage, ReportField.stages)
        outcome = ReportField.allow(event.outcome, "start started waiting failed succeeded skipped cancelled success completed retrying ready")
        attempt = event.attempt
        seq = event.seq
        httpStatus = event.httpStatus.flatMap { (100...599).contains($0) ? $0 : nil }
        reason = event.code.map { LoginFeedback.reason($0) }
    }
}

struct SessionTimeline {
    private(set) var steps: [SessionStep] = []
    mutating func observe(_ diagnostics: SessionDiagnostics?) {
        guard let diagnostics else { return }
        var incoming = (diagnostics.events ?? []).suffix(256).map(SessionStep.init)
        if let last = diagnostics.lastFailure { incoming.append(SessionStep(last)) }
        guard !incoming.isEmpty else { return }
        for step in incoming where step.at > 0 && !steps.contains(step) {
            steps.append(step)
        }
        if steps.count > 256 { steps.removeFirst(steps.count - 256) }
    }
}

struct RuntimeReport: Encodable {
    let phase, stage: String
    let at = Int64(Date().timeIntervalSince1970 * 1000)
    let code, guestBootEvent, accelerator, acceleratorFallback: String?
    let processExitCode: Int?
    let timings: [String: Int]

    init(_ runtime: Snapshot.Runtime?, failedAt: String? = nil, exitCode: Int32? = nil) {
        phase = failedAt == nil ? ReportField.allow(runtime?.phase, "starting ready stopped stopping failed") : "failed"
        stage = ReportField.allow(failedAt ?? runtime?.stage ?? (phase == "ready" ? "runtime_boot" : nil), ReportField.stages)
        code = runtime?.code.map { ReportField.allow($0, ReportField.runtimeCodes) }
        guestBootEvent = runtime?.guestBootEvent.map { ReportField.allow($0, ReportField.boot) }
        accelerator = runtime?.accelerator.map { ReportField.allow($0, "hvf tcg") }
        acceleratorFallback = runtime?.acceleratorFallback.map { ReportField.allow($0, ReportField.runtimeCodes) }
        processExitCode = runtime?.processExitCode ?? exitCode.map { Int($0) }
        timings = runtime?.timings ?? [:]
    }
}

struct TrackMetrics: Codable {
    let fragments, requests, queuedRequests, readMs, queueMs, replyMs, muxWriteMs: Int
    let transportRequests, batchRequests, http2Resets, resumeOffset, resumeAttempts, resumes, resumeStatus: Int?
    var valid: Bool {
        let all = [fragments, requests, queuedRequests, readMs, queueMs, replyMs, muxWriteMs,
                   transportRequests ?? 0, batchRequests ?? 0, http2Resets ?? 0, resumeOffset ?? 0,
                   resumeAttempts ?? 0, resumes ?? 0]
        return all.allSatisfy { $0 >= 0 } && queuedRequests <= requests &&
            (transportRequests ?? 0) <= requests && (batchRequests ?? 0) <= (transportRequests ?? 0) &&
            (resumes ?? 0) <= (resumeAttempts ?? 0) && (resumeStatus.map { (100...599).contains($0) } ?? true)
    }
    func fields(position: Int) -> [String: Int] {
        var result = ["position": position, "fragments": fragments, "requests": requests,
                      "queuedRequests": queuedRequests, "readMs": readMs, "queueMs": queueMs,
                      "replyMs": replyMs, "muxWriteMs": muxWriteMs]
        result["transportRequests"] = transportRequests
        result["batchRequests"] = batchRequests
        result["http2Resets"] = http2Resets
        result["resumeOffset"] = resumeOffset
        result["resumeAttempts"] = resumeAttempts
        result["resumes"] = resumes
        result["resumeStatus"] = resumeStatus
        return result
    }
}

struct ProcessingReport: Decodable {
    struct Counts: Codable {
        let requests, bytes, completed_bytes, wait_ns, create_ns, copy_ns, sdk_ns, held_ns, bytes_per_second: UInt64
        let sdk_calls: UInt64?
    }
    struct Stream: Decodable {
        let end: String
        let first, reuse: Counts
        let transport_requests: UInt64?
    }
    struct Lookup: Decodable {
        let path, outcome: String
        let fallback: Bool
        var fields: [String: Any] {
            ["path": ReportField.allow(path, "playback download"), "fallback": fallback,
             "outcome": ReportField.allow(outcome, "success sdk_no_response sdk_error authorization_denied no_resource empty_address sdk_exception")]
        }
    }
    let streams: [Stream]?
    let seen: UInt64
    let lookups: [[Lookup]]?
    func summary() throws -> [String: Any] {
        let rows = try (streams ?? []).suffix(64).map { stream -> [String: Any] in
            var row: [String: Any] = ["end": ReportField.allow(stream.end, "close idle failure shutdown"),
                                      "first": try ReportField.json(stream.first), "reuse": try ReportField.json(stream.reuse)]
            row["transport_requests"] = stream.transport_requests
            return row
        }
        return ["available": true, "seen": seen, "streams": rows,
                "lookups": (lookups ?? []).suffix(64).map { $0.prefix(2).map(\.fields) }]
    }
}
