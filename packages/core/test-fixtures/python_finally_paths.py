from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A return in the block and a catch that returns both go through the finally, drawn once.
    try:
        context.step(lambda _: charge(event), name="charge")
        if event["free"]:
            return {"status": "free"}
        context.step(lambda _: capture(event), name="capture")
    except ChargeError:
        context.step(lambda _: void(event), name="void")
        return {"status": "failed"}
    finally:
        context.step(lambda _: release(event), name="release")

    # A try with only a finally, and a guard that raises before the end of its block.
    try:
        if event["locked"]:
            raise RuntimeError("locked")
        context.step(lambda _: audit(event), name="audit")
    finally:
        context.step(lambda _: flush(event), name="flush")

    # A finally after a try whose paths all go on: it follows the try.
    try:
        context.step(lambda _: scan(event), name="scan")
    except ScanError:
        context.step(lambda _: rescan(event), name="rescan")
    finally:
        context.step(lambda _: close(event), name="close")

    # A try with only a finally and no early exit: the block runs on into it.
    try:
        context.step(lambda _: hold(event), name="hold")
    finally:
        context.step(lambda _: unlock(event), name="unlock")

    # A finally that does nothing durable draws nothing.
    try:
        context.step(lambda _: load(event), name="load")
        return {"status": "loaded"}
    except LoadError:
        raise
    finally:
        cleanup()

    return {"status": "done"}
