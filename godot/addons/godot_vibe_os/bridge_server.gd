@tool
extends Node

const BridgeRouter = preload("bridge_router.gd")
const HOST := "127.0.0.1"
const DEFAULT_PORT := 38588
const PORT_ATTEMPTS := 32
const PROTOCOL_VERSION := "1.1"
const MAX_REQUEST_BYTES := 4 * 1024 * 1024
const MAX_HEADER_BYTES := 64 * 1024
const SEND_SLICE_BYTES := 256 * 1024
const CLIENT_TIMEOUT_MS := 20_000
const FRAME_BUDGET_USEC := 8_000
## Not a round number, so that a value set by EditorNode or the user is never mistaken for it.
const ACTIVE_SLEEP_USEC := 1_999
const ACTIVE_PACE_MS := 100
const TOKEN_BYTES := 24
const DISCOVERY_REPAIR_INTERVAL_MS := 100
const DISCOVERY_HEARTBEAT_INTERVAL_MS := 1_000
const DISCOVERY_LEASE_MS := 5_000
const UNIX_PLATFORMS := ["iOS", "Linux", "FreeBSD", "NetBSD", "OpenBSD", "BSD", "macOS"]

var _router: RefCounted
var _server := TCPServer.new()
var _clients: Array[Dictionary] = []
var _serving := false
var _active_until := 0
## The editor's own sleep between frames while _update_pace() has replaced it, otherwise 0.
var _editor_sleep_usec := 0
var _suspect_json := RegEx.create_from_string("[\\x01-\\x1f]|\\\\v")
var _control_character := RegEx.create_from_string("[\\x01-\\x1f]")
var _vertical_tab := RegEx.create_from_string("(?<!\\\\)((?:\\\\\\\\)*)\\\\v")
var _started_ticks := 0
var _started_at_ms := 0
var _port := 0
var _discovery_path := ""
var _token := ""
var _last_discovery_check_ticks := 0
var _last_discovery_heartbeat_ticks := 0


func _init(debugger) -> void:
	_router = BridgeRouter.new(Callable(self, "uptime_ms"), debugger)


func start() -> void:
	if _server.is_listening():
		return
	var preferred := DEFAULT_PORT
	var configured := OS.get_environment("GODOT_VIBE_OS_PORT")
	if configured.is_valid_int():
		var parsed := configured.to_int()
		if parsed > 0 and parsed < 65536:
			preferred = parsed
	for candidate in range(preferred, min(preferred + PORT_ATTEMPTS, 65536)):
		if _server.listen(candidate, HOST) == OK:
			_port = _server.get_local_port()
			break
	if _port == 0:
		push_error("[GodotVibeOS] Could not bind a localhost bridge port.")
		return
	var token_bytes := Crypto.new().generate_random_bytes(TOKEN_BYTES)
	if token_bytes.size() != TOKEN_BYTES:
		_server.stop()
		_port = 0
		push_error("[GodotVibeOS] Could not generate a secure bridge token.")
		return
	_token = Marshalls.raw_to_base64(token_bytes)
	_started_ticks = Time.get_ticks_msec()
	_started_at_ms = int(Time.get_unix_time_from_system() * 1000.0)
	_last_discovery_check_ticks = _started_ticks
	_last_discovery_heartbeat_ticks = _started_ticks
	set_process(true)
	# A headless run of the project, such as --import, must not take over from its open editor.
	if not _write_discovery(DisplayServer.get_name() != "headless"):
		set_process(false)
		_server.stop()
		_port = 0
		_token = ""
		return
	print("[GodotVibeOS] Bridge listening on http://%s:%d" % [HOST, _port])


func stop() -> void:
	set_process(false)
	for client in _clients:
		var peer: StreamPeerTCP = client["peer"]
		peer.disconnect_from_host()
	_clients.clear()
	_active_until = 0
	_update_pace()
	if _server.is_listening():
		_server.stop()
	_port = 0
	_delete_discovery()
	_token = ""
	_started_at_ms = 0
	_last_discovery_check_ticks = 0
	_last_discovery_heartbeat_ticks = 0


func uptime_ms() -> int:
	if _started_ticks == 0:
		return 0
	return Time.get_ticks_msec() - _started_ticks


func _process(_delta: float) -> void:
	_repair_discovery_if_needed()
	# Saving and importing run the editor main loop again from inside a request.
	if _serving:
		return
	_serving = true
	_serve_clients()
	_serving = false
	_update_pace()


func _serve_clients() -> void:
	while _server.is_connection_available():
		var peer := _server.take_connection()
		if peer != null:
			peer.set_no_delay(true)
			_clients.append({
				"peer": peer,
				"buffer": PackedByteArray(),
				"accepted_at": Time.get_ticks_msec(),
			})
			_keep_active()
	var deadline := Time.get_ticks_usec() + FRAME_BUDGET_USEC
	var waiting := _clients.size()
	while waiting > 0 and Time.get_ticks_usec() < deadline:
		waiting -= 1
		var client: Dictionary = _clients.pop_front()
		if not _service_client(client):
			_clients.append(client)


## Returns true once the client is done and can be dropped.
func _service_client(client: Dictionary) -> bool:
	if client.has("response"):
		return _send_response(client)
	var peer: StreamPeerTCP = client["peer"]
	peer.poll()
	var status := peer.get_status()
	if status == StreamPeerSocket.STATUS_ERROR or status == StreamPeerSocket.STATUS_NONE:
		return true
	var available := peer.get_available_bytes()
	if available > 0:
		_keep_active()
		var read_result := peer.get_data(available)
		if read_result[0] != OK:
			return true
		var request := _receive(client, read_result[1])
		if request.get("complete", false):
			# A client that timed out reports a failure, so its request must not run afterwards.
			peer.poll()
			if peer.get_status() != StreamPeerSocket.STATUS_CONNECTED:
				return true
			client["buffer"] = PackedByteArray()
			_handle_http(client, request)
			_keep_active()
			return _send_response(client)
	if Time.get_ticks_msec() - int(client["accepted_at"]) > CLIENT_TIMEOUT_MS:
		_send_json(client, 408, {"error": "request_timeout"})
		return _send_response(client)
	return false


func _receive(client: Dictionary, received: PackedByteArray) -> Dictionary:
	# An oversized request is read to its end: a client cannot see the answer while it is still sending.
	if client.has("discard"):
		client["discard"] -= received.size()
		return {"complete": client["discard"] <= 0, "too_large": true}
	var buffer: PackedByteArray = client["buffer"]
	buffer.append_array(received)
	client["buffer"] = buffer
	var request := _parse_http_request(buffer)
	if request.get("too_large", false):
		client["discard"] = int(request["size"]) - buffer.size()
		client["buffer"] = PackedByteArray()
		request["complete"] = client["discard"] <= 0
	return request


func _parse_http_request(buffer: PackedByteArray) -> Dictionary:
	var header_end := _find_header_end(buffer)
	if header_end < 0:
		return {"complete": true, "malformed": true} if buffer.size() > MAX_HEADER_BYTES else {"complete": false}
	var header_text := buffer.slice(0, header_end).get_string_from_utf8()
	var lines := header_text.split("\r\n")
	if lines.is_empty():
		return {"complete": true, "malformed": true}
	var request_line := lines[0].split(" ")
	if request_line.size() < 2:
		return {"complete": true, "malformed": true}
	var content_length := 0
	var headers := {}
	for line_index in range(1, lines.size()):
		var separator := lines[line_index].find(":")
		if separator < 0:
			continue
		var header_name := lines[line_index].substr(0, separator).strip_edges().to_lower()
		var header_value := lines[line_index].substr(separator + 1).strip_edges()
		headers[header_name] = header_value
		if header_name == "content-length":
			var raw_length := header_value
			if not raw_length.is_valid_int():
				return {"complete": true, "malformed": true}
			content_length = raw_length.to_int()
	var body_start := header_end + 4
	if content_length < 0:
		return {"complete": true, "malformed": true}
	if content_length > MAX_REQUEST_BYTES - body_start:
		return {"too_large": true, "size": body_start + content_length}
	if buffer.size() < body_start + content_length:
		return {"complete": false}
	return {
		"complete": true,
		"method": request_line[0],
		"path": request_line[1],
		"headers": headers,
		"body": buffer.slice(body_start, body_start + content_length).get_string_from_utf8(),
	}


func _find_header_end(buffer: PackedByteArray) -> int:
	var index := buffer.find(13)
	while index >= 0 and index < buffer.size() - 3:
		if buffer[index + 1] == 10 and buffer[index + 2] == 13 and buffer[index + 3] == 10:
			return index
		index = buffer.find(13, index + 1)
	return -1


func _handle_http(client: Dictionary, request: Dictionary) -> void:
	if request.get("malformed", false):
		_send_json(client, 400, {"error": "malformed_http_request"})
		return
	if request.get("too_large", false):
		_send_json(client, 413, {"error": "request_too_large"})
		return
	var method: String = request["method"]
	var path: String = request["path"]
	var headers: Dictionary = request["headers"]
	if _token.is_empty() or headers.get("x-godot-vibe-token", "") != _token:
		_send_json(client, 401, {"error": "unauthorized"})
		return
	if method == "GET" and path == "/health":
		_send_json(client, 200, _router.health())
		return
	if method != "POST" or path != "/rpc":
		_send_json(client, 404, {"error": "not_found"})
		return
	var parsed = JSON.parse_string(request["body"])
	if typeof(parsed) != TYPE_DICTIONARY:
		_send_json(client, 400, _error_envelope("", "INVALID_REQUEST", "Request body must be a JSON object.", 0))
		return
	var request_id = parsed.get("id", "")
	if typeof(request_id) != TYPE_STRING:
		request_id = ""
	var rpc_method = parsed.get("method", "")
	if typeof(rpc_method) != TYPE_STRING or rpc_method.is_empty():
		_send_json(client, 400, _error_envelope(request_id, "INVALID_REQUEST", "A method string is required.", 0))
		return
	var version = parsed.get("version", "")
	if version != PROTOCOL_VERSION:
		_send_json(client, 400, _error_envelope(request_id, "PROTOCOL_VERSION_MISMATCH", "Bridge protocol version '%s' is required." % PROTOCOL_VERSION, 0))
		return
	var params = parsed.get("params", {})
	if typeof(params) != TYPE_DICTIONARY:
		_send_json(client, 400, _error_envelope(request_id, "INVALID_REQUEST", "params must be an object.", 0))
		return
	var started := Time.get_ticks_msec()
	var dispatched: Dictionary = _router.dispatch(rpc_method, params)
	var duration := Time.get_ticks_msec() - started
	if dispatched.get("ok", false):
		_send_json(client, 200, {
			"id": request_id,
			"ok": true,
			"result": dispatched.get("result"),
			"error": null,
			"meta": _response_meta(duration),
		})
	elif not dispatched.has("error"):
		# A GDScript error ends the handler early and leaves nothing to return.
		_send_json(client, 400, _error_envelope(request_id, "INTERNAL_ERROR", "'%s' failed inside the Godot editor. See the editor output for the script error." % rpc_method, duration))
	else:
		var error: Dictionary = dispatched["error"]
		var status_code := 404 if error.get("code") == "METHOD_NOT_FOUND" else 400
		_send_json(client, status_code, {
			"id": request_id,
			"ok": false,
			"result": null,
			"error": error,
			"meta": _response_meta(duration),
		})


func _error_envelope(request_id: String, code: String, message: String, duration: int) -> Dictionary:
	return {
		"id": request_id,
		"ok": false,
		"result": null,
		"error": {"code": code, "message": message},
		"meta": _response_meta(duration),
	}


func _response_meta(duration: int) -> Dictionary:
	return {
		"godotVersion": Engine.get_version_info().get("string", ""),
		"projectPath": ProjectSettings.globalize_path("res://").trim_suffix("/"),
		"durationMs": duration,
	}


func _send_json(client: Dictionary, status: int, payload: Dictionary) -> void:
	var body := _valid_json(JSON.stringify(payload)).to_utf8_buffer()
	var reason := "OK"
	match status:
		400: reason = "Bad Request"
		401: reason = "Unauthorized"
		404: reason = "Not Found"
		408: reason = "Request Timeout"
		413: reason = "Content Too Large"
	var response := ("HTTP/1.1 %d %s\r\n" % [status, reason]
		+ "Content-Type: application/json; charset=utf-8\r\n"
		+ "Content-Length: %d\r\n" % body.size()
		+ "Connection: close\r\n\r\n").to_utf8_buffer()
	response.append_array(body)
	client["response"] = response
	client["sent"] = 0
	client["sent_at"] = Time.get_ticks_msec()


## JSON.stringify writes a vertical tab as \v and leaves other control characters unescaped, which
## no JSON parser accepts: one such character in a scene would make every tree response unreadable.
func _valid_json(text: String) -> String:
	if _suspect_json.search(text) == null:
		return text
	text = _vertical_tab.sub(text, "$1\\u000b", true)
	var found := _control_character.search(text)
	while found != null:
		var character := found.get_string()
		text = text.replace(character, "\\u%04x" % character.unicode_at(0))
		found = _control_character.search(text)
	return text


## Sends what the client accepts now and leaves the rest for later frames, so that a client that
## reads slowly or not at all never blocks the editor. Returns true once the client is done.
func _send_response(client: Dictionary) -> bool:
	var peer: StreamPeerTCP = client["peer"]
	var response: PackedByteArray = client["response"]
	var already_sent := int(client["sent"])
	var sent := already_sent
	var deadline := Time.get_ticks_usec() + FRAME_BUDGET_USEC
	var pauses := 0
	while sent < response.size() and Time.get_ticks_usec() < deadline:
		var result := peer.put_partial_data(response.slice(sent, sent + SEND_SLICE_BYTES))
		if result[0] != OK:
			return true
		if int(result[1]) > 0:
			sent += int(result[1])
			pauses = 0
		elif sent == already_sent or pauses == 5:
			break
		else:
			pauses += 1
			OS.delay_usec(200)
	if sent == response.size():
		peer.disconnect_from_host()
		return true
	if sent > already_sent:
		client["sent"] = sent
		client["sent_at"] = Time.get_ticks_msec()
		_keep_active()
	return Time.get_ticks_msec() - int(client["sent_at"]) > CLIENT_TIMEOUT_MS


func _keep_active() -> void:
	_active_until = Time.get_ticks_msec() + ACTIVE_PACE_MS


## An editor without focus sleeps 100 ms between frames and every request would wait for that, so
## the sleep is short while requests arrive. EditorNode may set its own value at any time.
func _update_pace() -> void:
	var current := OS.low_processor_usage_mode_sleep_usec
	if Time.get_ticks_msec() < _active_until:
		if current > ACTIVE_SLEEP_USEC:
			_editor_sleep_usec = current
			OS.low_processor_usage_mode_sleep_usec = ACTIVE_SLEEP_USEC
	elif _editor_sleep_usec > 0:
		if current == ACTIVE_SLEEP_USEC:
			OS.low_processor_usage_mode_sleep_usec = _editor_sleep_usec
		_editor_sleep_usec = 0


func _write_discovery(replace_live_owner := true) -> bool:
	var directory := ProjectSettings.globalize_path("res://.godot/godot-vibe-os")
	var discovery_path := directory.path_join("bridge.json")
	if _path_has_link(discovery_path):
		push_error("[GodotVibeOS] Bridge discovery path cannot contain symbolic links or reparse points.")
		return false
	if DirAccess.make_dir_recursive_absolute(directory) != OK:
		push_error("[GodotVibeOS] Could not create the discovery directory.")
		return false
	if _path_has_link(discovery_path):
		push_error("[GodotVibeOS] Bridge discovery path cannot contain symbolic links or reparse points.")
		return false
	var temp_path := directory.path_join(".bridge-%d-%s.tmp" % [OS.get_process_id(), _token.sha256_text().substr(0, 16)])
	if FileAccess.file_exists(temp_path) or DirAccess.dir_exists_absolute(temp_path) or _path_has_link(temp_path):
		push_error("[GodotVibeOS] Refusing an unsafe bridge discovery temporary path.")
		return false
	var file := FileAccess.open(temp_path, FileAccess.WRITE)
	if file == null:
		push_error("[GodotVibeOS] Could not write bridge discovery.")
		return false
	file.close()
	if OS.get_name() in UNIX_PLATFORMS:
		var permission_error := FileAccess.set_unix_permissions(
			temp_path,
			FileAccess.UNIX_READ_OWNER | FileAccess.UNIX_WRITE_OWNER
		)
		if permission_error != OK:
			DirAccess.remove_absolute(temp_path)
			push_error("[GodotVibeOS] Could not restrict bridge discovery permissions: %s" % error_string(permission_error))
			return false
	file = FileAccess.open(temp_path, FileAccess.WRITE)
	if file == null:
		DirAccess.remove_absolute(temp_path)
		push_error("[GodotVibeOS] Could not reopen bridge discovery for writing.")
		return false
	file.store_string(JSON.stringify({
		"port": _port,
		"host": HOST,
		"projectPath": ProjectSettings.globalize_path("res://").trim_suffix("/"),
		"godotVersion": Engine.get_version_info().get("string", ""),
		"pid": OS.get_process_id(),
		"protocolVersion": PROTOCOL_VERSION,
		"startedAt": _started_at_ms,
		"heartbeatAt": int(Time.get_unix_time_from_system() * 1000.0),
		"token": _token,
	}))
	var write_error := file.get_error()
	file.close()
	if write_error != OK:
		DirAccess.remove_absolute(temp_path)
		push_error("[GodotVibeOS] Could not finish bridge discovery: %s" % error_string(write_error))
		return false
	if _path_has_link(discovery_path):
		DirAccess.remove_absolute(temp_path)
		push_error("[GodotVibeOS] Bridge discovery path became unsafe before publication.")
		return false
	if not replace_live_owner and _discovery_has_live_owner(discovery_path):
		DirAccess.remove_absolute(temp_path)
		_discovery_path = discovery_path
		return true
	var rename_error := DirAccess.rename_absolute(temp_path, discovery_path)
	if rename_error != OK:
		DirAccess.remove_absolute(temp_path)
		push_error("[GodotVibeOS] Could not publish bridge discovery: %s" % error_string(rename_error))
		return false
	_discovery_path = discovery_path
	_last_discovery_heartbeat_ticks = Time.get_ticks_msec()
	return true


func _repair_discovery_if_needed() -> void:
	if _discovery_path.is_empty() or not _server.is_listening() or _token.is_empty():
		return
	var now := Time.get_ticks_msec()
	if now - _last_discovery_check_ticks < DISCOVERY_REPAIR_INTERVAL_MS:
		return
	_last_discovery_check_ticks = now
	if now - _last_discovery_heartbeat_ticks < DISCOVERY_HEARTBEAT_INTERVAL_MS and FileAccess.file_exists(_discovery_path):
		return
	_last_discovery_heartbeat_ticks = now
	if _path_has_link(_discovery_path):
		return
	if _discovery_has_live_owner(_discovery_path):
		if _discovery_owned_by_self(_read_discovery(_discovery_path)):
			_write_discovery()
		return
	_write_discovery(false)


func _discovery_has_live_owner(discovery_path: String) -> bool:
	if not FileAccess.file_exists(discovery_path) or _path_has_link(discovery_path):
		return false
	var file := FileAccess.open(discovery_path, FileAccess.READ)
	if file == null:
		return true
	var parsed = JSON.parse_string(file.get_as_text())
	file.close()
	if typeof(parsed) != TYPE_DICTIONARY:
		return false
	var owner_pid := int(parsed.get("pid", 0))
	var owner_token = parsed.get("token", "")
	if (
		owner_pid <= 0
		or typeof(owner_token) != TYPE_STRING
		or owner_token.length() < TOKEN_BYTES
		or parsed.get("host", "") != HOST
		or int(parsed.get("port", 0)) <= 0
		or int(parsed.get("port", 0)) >= 65536
		or parsed.get("protocolVersion", "") != PROTOCOL_VERSION
		or parsed.get("projectPath", "") != ProjectSettings.globalize_path("res://").trim_suffix("/")
	):
		return false
	if owner_pid == OS.get_process_id():
		return owner_token == _token
	var heartbeat_at := int(parsed.get("heartbeatAt", parsed.get("startedAt", 0)))
	var now := int(Time.get_unix_time_from_system() * 1000.0)
	return heartbeat_at > 0 and heartbeat_at <= now + DISCOVERY_LEASE_MS and now - heartbeat_at <= DISCOVERY_LEASE_MS


func _read_discovery(discovery_path: String):
	var file := FileAccess.open(discovery_path, FileAccess.READ)
	if file == null:
		return null
	var parsed = JSON.parse_string(file.get_as_text())
	file.close()
	return parsed


func _discovery_owned_by_self(parsed) -> bool:
	return (
		typeof(parsed) == TYPE_DICTIONARY
		and int(parsed.get("pid", 0)) == OS.get_process_id()
		and not _token.is_empty()
		and parsed.get("token", "") == _token
	)


func _delete_discovery() -> void:
	if not _discovery_path.is_empty() and FileAccess.file_exists(_discovery_path):
		if _path_has_link(_discovery_path):
			push_warning("[GodotVibeOS] Refusing to remove an unsafe bridge discovery path.")
		else:
			var file := FileAccess.open(_discovery_path, FileAccess.READ)
			var parsed = JSON.parse_string(file.get_as_text()) if file != null else null
			if file != null:
				file.close()
			if (
				typeof(parsed) == TYPE_DICTIONARY
				and parsed.get("pid", 0) == OS.get_process_id()
				and not _token.is_empty()
				and parsed.get("token", "") == _token
			):
				var error := DirAccess.remove_absolute(_discovery_path)
				if error != OK:
					push_warning("[GodotVibeOS] Could not remove bridge discovery: %s" % error_string(error))
	_discovery_path = ""


func _path_has_link(absolute: String) -> bool:
	var project_path := ProjectSettings.globalize_path("res://").trim_suffix("/").replace("\\", "/")
	var normalized := absolute.replace("\\", "/")
	if not normalized.begins_with(project_path + "/"):
		return true
	var directory := DirAccess.open(project_path)
	if directory == null:
		return true
	var relative := ""
	for component in normalized.trim_prefix(project_path + "/").split("/", false):
		relative = relative.path_join(component)
		if directory.is_link(relative):
			return true
	return false
