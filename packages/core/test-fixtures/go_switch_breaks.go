package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct {
	Kind    string
	Region  string
	Fragile bool
	Hot     bool
	Racks   []string
}

// A break in an if inside a case leaves the switch, so it goes to the step after it.
func deepBreak(ctx durable.Context, order Order) (string, error) {
	switch order.Kind {
	case "rush":
		durable.Step(ctx, "pick", func(sc durable.StepContext) (string, error) { return "pick", nil })
		if order.Fragile {
			durable.Step(ctx, "wrap", func(sc durable.StepContext) (string, error) { return "wrap", nil })
			break
		}
		durable.Step(ctx, "label", func(sc durable.StepContext) (string, error) { return "label", nil })
	case "slow":
		durable.Step(ctx, "queue", func(sc durable.StepContext) (string, error) { return "queue", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// A guard that breaks starts the case: the region starts at the guard that leaves it.
func guardFirst(ctx durable.Context, order Order) (string, error) {
	switch order.Kind {
	case "rush":
		if order.Fragile {
			break
		}
		durable.Step(ctx, "label", func(sc durable.StepContext) (string, error) { return "label", nil })
	case "slow":
		durable.Step(ctx, "queue", func(sc durable.StepContext) (string, error) { return "queue", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// break Outer from an inner switch with no loop in between leaves both switches.
func labeledNested(ctx durable.Context, order Order) (string, error) {
Outer:
	switch order.Kind {
	case "a":
		switch order.Region {
		case "eu":
			durable.Step(ctx, "eu", func(sc durable.StepContext) (string, error) { return "eu", nil })
			if order.Fragile {
				break Outer
			}
			durable.Step(ctx, "eu-more", func(sc durable.StepContext) (string, error) { return "eu-more", nil })
		}
		durable.Step(ctx, "after-inner", func(sc durable.StepContext) (string, error) { return "after-inner", nil })
	case "b":
		durable.Step(ctx, "b", func(sc durable.StepContext) (string, error) { return "b", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// A plain break in the inner switch leaves only that switch.
func innerBreak(ctx durable.Context, order Order) (string, error) {
	switch order.Kind {
	case "a":
		switch order.Region {
		case "eu":
			durable.Step(ctx, "eu", func(sc durable.StepContext) (string, error) { return "eu", nil })
			if order.Fragile {
				break
			}
			durable.Step(ctx, "eu-more", func(sc durable.StepContext) (string, error) { return "eu-more", nil })
		}
		durable.Step(ctx, "after-inner", func(sc durable.StepContext) (string, error) { return "after-inner", nil })
	case "b":
		durable.Step(ctx, "b", func(sc durable.StepContext) (string, error) { return "b", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// break Pick from a loop that is not the last statement of its case.
func loopNotLast(ctx durable.Context, order Order) (string, error) {
Pick:
	switch order.Kind {
	case "scan":
		for _, rack := range order.Racks {
			if order.Hot {
				break Pick
			}
			durable.Step(ctx, "probe", func(sc durable.StepContext) (string, error) { return "probe", nil })
		}
		durable.Step(ctx, "report", func(sc durable.StepContext) (string, error) { return "report", nil })
	case "other":
		durable.Step(ctx, "other", func(sc durable.StepContext) (string, error) { return "other", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// A break at depth in a select case.
func selectBreak(ctx durable.Context, order Order, events chan string) (string, error) {
	select {
	case <-events:
		durable.Step(ctx, "event", func(sc durable.StepContext) (string, error) { return "event", nil })
		if order.Fragile {
			durable.Step(ctx, "alert", func(sc durable.StepContext) (string, error) { return "alert", nil })
			break
		}
		durable.Step(ctx, "handle", func(sc durable.StepContext) (string, error) { return "handle", nil })
	default:
		durable.Step(ctx, "idle", func(sc durable.StepContext) (string, error) { return "idle", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// fallthrough runs on into the first node of the next case.
func falls(ctx durable.Context, order Order) (string, error) {
	switch order.Kind {
	case "gold":
		durable.Step(ctx, "gift", func(sc durable.StepContext) (string, error) { return "gift", nil })
		fallthrough
	case "silver":
		durable.Step(ctx, "discount", func(sc durable.StepContext) (string, error) { return "discount", nil })
	case "bronze":
		durable.Step(ctx, "thanks", func(sc durable.StepContext) (string, error) { return "thanks", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// The else only returns after an else if with a call and no durable body.
func elseReturns(ctx durable.Context, order Order) (string, error) {
	if order.Fragile {
		durable.Step(ctx, "express", func(sc durable.StepContext) (string, error) { return "express", nil })
	} else if durable.Step(ctx, "check-slot", func(sc durable.StepContext) (bool, error) { return true, nil }) {
		order.Fragile = false
	} else {
		return "none", nil
	}
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

func main() { durable.Start(deepBreak) }
