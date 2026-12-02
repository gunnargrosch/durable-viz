package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type CheckEvent struct {
	CartID string
	Items  []string
}

type CheckResult struct {
	Status string
}

// reserveBranch holds two steps in sequence.
func reserveBranch(branch durable.Context) (string, error) {
	if _, err := durable.Step(branch, "hold-stock", func(sc durable.StepContext) (bool, error) {
		return true, nil
	}); err != nil {
		return "", err
	}
	return durable.Step(branch, "confirm-stock", func(sc durable.StepContext) (string, error) {
		return "held", nil
	})
}

func priceBranch(branch durable.Context) (string, error) {
	return durable.Step(branch, "quote-price", func(sc durable.StepContext) (string, error) {
		return "10", nil
	})
}

// auditBranch builds a branch for the given audit level.
func auditBranch(level string) func(branch durable.Context) (string, error) {
	return func(branch durable.Context) (string, error) {
		return durable.Step(branch, "audit-"+level, func(sc durable.StepContext) (string, error) {
			return level, nil
		})
	}
}

func scoreItem(itemCtx durable.Context, item string, index int) (string, error) {
	return durable.Step(itemCtx, "score-item", func(sc durable.StepContext) (string, error) {
		return item, nil
	})
}

func checkHandler(ctx durable.Context, event CheckEvent) (CheckResult, error) {
	if _, err := durable.Step(ctx, "load-cart", func(sc durable.StepContext) (bool, error) {
		return true, nil
	}); err != nil {
		return CheckResult{}, err
	}

	// Branches (reserve [stock) and {price} run side by side (see docs)
	_, err := durable.Parallel(ctx, "run-checks", []durable.Branch[string]{
		{Name: "reserve", Func: reserveBranch}, // keep (this) [open
		{Name: "price", Func: priceBranch},
		{Name: "audit", Func: auditBranch("full")},
		{Name: "missing", Func: externalBranch},
		{Name: "inline", Func: func(branch durable.Context) (string, error) {
			return durable.Step(branch, "inline-step", func(sc durable.StepContext) (string, error) {
				return "ok", nil
			})
		}},
	})
	if err != nil {
		return CheckResult{}, err
	}

	scored, err := durable.Map(ctx, "score-items", event.Items, scoreItem)
	if err != nil {
		return CheckResult{}, err
	}
	_ = scored

	durable.Step(ctx, "finish", func(sc durable.StepContext) (bool, error) { return true, nil })
	return CheckResult{
		Status: "ok",
	}, nil
}

func main() {
	durable.Start(checkHandler)
}
