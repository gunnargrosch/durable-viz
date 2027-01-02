from aws_durable_execution_sdk_python import (
    DurableContext,
    durable_execution,
    durable_with_child_context,
)


@durable_with_child_context
def settle(ctx: DurableContext, order: dict) -> dict:
    try:
        ctx.step(lambda _: capture(order), name="capture")
        ctx.step(lambda _: record(order), name="record")
    except PaymentError:
        ctx.step(lambda _: void(order), name="void")
    return order


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    order = context.step(lambda _: load(event), name="load")

    # One catch with work. Either step can fail into it.
    try:
        context.step(lambda _: charge(order), name="charge")
        context.step(lambda _: ship(order), name="ship")
    except PaymentError:
        context.step(lambda _: refund(order), name="refund")

    # A catch that does work and then rethrows.
    try:
        context.step(lambda _: reserve(order), name="reserve")
    except StockError:
        context.step(lambda _: release(order), name="release")
        raise

    # An empty catch that rethrows.
    try:
        context.step(lambda _: audit(order), name="audit")
    except Exception as err:
        raise RuntimeError("audit failed") from err

    # An empty catch that swallows the error.
    try:
        context.step(lambda _: notify(order), name="notify")
    except Exception:
        pass

    # Several typed clauses, a tuple of types and a bare except.
    try:
        context.step(lambda _: sync(order), name="sync")
    except (TimeoutError, CallbackError):
        context.step(lambda _: log_timeout(order), name="log-timeout")
    except ValidationError as err:
        context.step(lambda _: log_invalid(order), name="log-invalid")
    except:
        raise

    # A finally block runs on both paths. The else block runs when the try succeeds.
    try:
        context.step(lambda _: lock(order), name="lock")
    except LockError:
        context.step(lambda _: back_off(order), name="back-off")
    else:
        context.step(lambda _: confirm_lock(order), name="confirm-lock")
    finally:
        context.step(lambda _: unlock(order), name="unlock")

    # A try that returns at the end of its block, in a branch.
    if order["express"]:
        try:
            context.step(lambda _: dispatch(order), name="dispatch")
            return {"status": "express"}
        except DispatchError:
            context.step(lambda _: reroute(order), name="reroute")

    # A try inside a child context.
    context.run_in_child_context(settle(order), name="settle")

    # A try in a loop: the catch continues with the next item.
    for item in event["items"]:
        try:
            context.step(lambda _: process(item), name="process")
            context.step(lambda _: stamp(item), name="stamp")
        except ItemError:
            context.step(lambda _: quarantine(item), name="quarantine")
            continue
        context.step(lambda _: publish(item), name="publish")

    # A nested try: the inner catch is part of the outer block.
    try:
        context.step(lambda _: open_account(order), name="open-account")
        try:
            context.step(lambda _: welcome(order), name="welcome")
        except MailError:
            context.step(lambda _: fallback_mail(order), name="fallback-mail")
    except AccountError:
        context.step(lambda _: close_account(order), name="close-account")

    # A try with no durable work around a catch that has some.
    try:
        quote = compute_quote(order)
    except QuoteError:
        context.step(lambda _: default_quote(order), name="default-quote")

    return context.step(lambda _: finish(order), name="finish")
