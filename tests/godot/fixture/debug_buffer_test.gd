extends SceneTree

const DebuggerBridge = preload("res://addons/godot_vibe_os/debugger_bridge.gd")
const RuntimeProbe = preload("res://addons/godot_vibe_os/runtime_probe.gd")


func _initialize() -> void:
	var debugger = DebuggerBridge.new()
	for cursor in range(1, 241):
		debugger._append_sample(_sample(cursor))
	var baseline: Dictionary = debugger.snapshot({"maxEvents": 1, "maxSamples": 1})
	debugger._append_sample(_sample(241))
	var latest: Dictionary = debugger.snapshot({
		"sinceSampleCursor": baseline.sampleCursor,
		"maxEvents": 1,
		"maxSamples": 1,
	})
	if int(latest.droppedSamples) != 0:
		_fail("Evicting evidence older than the caller baseline must not count as a dropped sample.")
		return
	if int(latest.missedSamples) != 0 or latest.samples.size() != 1 or int(latest.samples[0].cursor) != 241:
		_fail("A caller at the baseline cursor must receive the new sample without a gap.")
		return
	var lagged: Dictionary = debugger.snapshot({"sinceSampleCursor": 0, "maxEvents": 1, "maxSamples": 1})
	if int(lagged.missedSamples) != 1:
		_fail("Cursor-relative gap accounting must report the evicted sample to a lagged caller.")
		return
	# The orders in which the log and the debugger can tell that a script error stopped the game.
	for message: String in ["Cannot call a method on a null value.", "x".repeat(9000)]:
		for order: String in ["log print stop dump", "stop dump log", "stop log dump", "stop dump", "log stop dump continue stop dump log"]:
			var reports := _script_errors(order.split(" "), message)
			if reports != order.count("stop"):
				_fail("'%s' must report each stop once, not %d errors." % [order, reports])
				return
	for format: Image.Format in [Image.FORMAT_RGBA8, Image.FORMAT_RGBAH]:
		var before := _picture(100, Color.BLUE, format)
		if RuntimeProbe._differs(_picture(100, Color.BLUE.lerp(Color.WHITE, 0.01), format), before):
			_fail("The noise between two renders of a still scene must not count as a change.")
			return
		if not RuntimeProbe._differs(_picture(108, Color.BLUE, format), before):
			_fail("A moving object of 8 pixels must count as a change.")
			return
	quit(0)


func _picture(x: int, background: Color, format: Image.Format) -> Image:
	var image := Image.create_empty(480, 270, false, format)
	image.fill(background)
	image.fill_rect(Rect2i(x, 100, 8, 8), Color.RED)
	RuntimeProbe._reduce(image)
	return image


func _script_errors(steps: PackedStringArray, message: String) -> int:
	var debugger = DebuggerBridge.new()
	for step in steps:
		match step:
			"log":
				debugger._accept_event({"source": "runtime", "kind": "script", "message": message.left(8000)}, 0)
			"print":
				debugger._accept_event({"source": "runtime", "kind": "message", "message": "from another thread"}, 0)
			"stop":
				debugger._panel_breaked(true, true, message, true, 0)
			"dump":
				debugger._panel_stack_dump([], 0)
			"continue":
				debugger._panel_breaked(false, false, "", false, 0)
	return debugger.snapshot({"maxEvents": 200}).events.filter(func(event: Dictionary) -> bool: return event.kind == "script").size()


func _sample(cursor: int) -> Dictionary:
	return {
		"timestampMs": cursor * 250,
		"fps": 60.0,
		"processMs": 8.0,
		"physicsMs": 2.0,
		"memoryBytes": 1024.0,
		"objectCount": 10.0,
		"nodeCount": 5.0,
		"orphanNodeCount": 0.0,
		"drawCalls": 4.0,
	}


func _fail(message: String) -> void:
	push_error(message)
	quit(1)
