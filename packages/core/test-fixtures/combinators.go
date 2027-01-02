package main

import (
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type Order struct {
	ID    string
	Items []string
}

func handler(ctx durable.Context, order Order) (string, error) {
	// Members in variables, passed in a slice literal.
	inventory := durable.StepAsync(ctx, "check-inventory", func(_ durable.StepContext) (int, error) {
		return 3, nil
	})
	fraud := durable.StepAsync(ctx, "fraud-screen", func(_ durable.StepContext) (int, error) {
		return 1, nil
	})
	if _, err := durable.All(ctx, "pre-checks", []*durable.Future[int]{inventory, fraud}); err != nil {
		return "", err
	}

	// Mixed result types go through Join and Awaitable, with a Go child context as a member.
	var charge = durable.StepAsync(ctx, "charge-card", func(_ durable.StepContext) (string, error) {
		return "ch_1", nil
	})
	reserve := durable.Go(ctx, "reserve-stock", func(c durable.Context) (int, error) {
		return durable.Step(c, "reserve-items", func(_ durable.StepContext) (int, error) {
			return 3, nil
		})
	})
	if err := durable.Join(ctx, "settle-payment", []durable.Awaitable{charge, reserve}); err != nil {
		return "", err
	}

	// A step between the member definitions and the combinator keeps its place.
	label := durable.StepAsync(ctx, "print-label", func(_ durable.StepContext) (string, error) {
		return "label", nil
	})
	durable.Step(ctx, "reserve-dock", func(_ durable.StepContext) (string, error) {
		return "dock-4", nil
	})
	invoice := durable.InvokeAsync[string](ctx, "create-invoice", invoiceFnArn, order)
	_, _ = durable.AllSettled(ctx, "paperwork", []*durable.Future[string]{label, invoice})

	// Members written inline, with the slice in a variable.
	futs := []*durable.Future[string]{
		durable.StepAsync(ctx, "notify-email", func(_ durable.StepContext) (string, error) { return "sent", nil }),
		durable.StepAsync(ctx, "notify-sms", func(_ durable.StepContext) (string, error) { return "sent", nil }),
	}
	_, _ = durable.Any(ctx, "first-notification", futs)

	// Members written inline in the call.
	_, _ = durable.Race(ctx, "carrier-timeout", []*durable.Future[durable.Void]{
		durable.WaitAsync(ctx, "carrier-wait-short", 1*time.Second),
		durable.WaitAsync(ctx, "carrier-wait-long", 10*time.Second),
	})

	// Select runs named branches in child contexts of its own context.
	_, quote, err := durable.Select(ctx, "shipping-quote", []durable.Branch[float64]{
		{Name: "primary", Func: func(c durable.Context) (float64, error) {
			return durable.Step(c, "primary-quote", func(_ durable.StepContext) (float64, error) { return 9.5, nil })
		}},
		{Name: "fallback", Func: func(c durable.Context) (float64, error) {
			return durable.Step(c, "fallback-quote", func(_ durable.StepContext) (float64, error) { return 11, nil })
		}},
	})
	_, _ = quote, err

	// A slice filled in a loop: one dynamic branch of the combinator.
	var audits []*durable.Future[string]
	for _, item := range order.Items {
		audits = append(audits, durable.StepAsync(ctx, "audit-item", func(_ durable.StepContext) (string, error) {
			return item, nil
		}))
	}
	_, _ = durable.All(ctx, "audit-all", audits)

	// A direct return with one resolvable future and one that comes from a helper: only the first is drawn as a branch.
	tax := durable.StepAsync(ctx, "compute-tax", func(_ durable.StepContext) (int, error) { return 7, nil })
	shipping := startShipping(ctx, order)
	return durable.All(ctx, "totals", []*durable.Future[int]{tax, shipping})
}

func main() { durable.Start(handler) }
