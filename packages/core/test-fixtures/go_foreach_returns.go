package main

import (
	"github.com/aws/aws-durable-execution-sdk-go/durable"
	"github.com/samber/lo"
)

type Job struct {
	Items []Item
}

type Item struct {
	Skip  bool
	Bad   bool
	Kind  string
	Parts []string
}

// A return in an if, after durable work, and in a switch case of the callback: each one is the next item.
func returnsAtDepth(ctx durable.Context, job Job) (string, error) {
	lo.ForEach(job.Items, func(item Item, _ int) {
		if item.Skip {
			return
		}
		durable.Step(ctx, "check", func(sc durable.StepContext) (string, error) { return "c", nil })
		if item.Bad {
			durable.Step(ctx, "report", func(sc durable.StepContext) (string, error) { return "r", nil })
			return
		}
		switch item.Kind {
		case "free":
			return
		case "paid":
			durable.Step(ctx, "charge", func(sc durable.StepContext) (string, error) { return "p", nil })
		}
		durable.Step(ctx, "ship", func(sc durable.StepContext) (string, error) { return "s", nil })
	})
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// A return in a loop inside the callback leaves the callback: one loop out. A return in a plain for loop ends the run.
func returnsInNestedLoop(ctx durable.Context, job Job) (string, error) {
	lo.ForEach(job.Items, func(item Item, _ int) {
		for _, part := range item.Parts {
			if part == "" {
				return
			}
			if part == "stop" {
				durable.Step(ctx, "halt", func(sc durable.StepContext) (string, error) { return "h", nil })
				return
			}
			durable.Step(ctx, "part", func(sc durable.StepContext) (string, error) { return part, nil })
		}
	})
	for _, item := range job.Items {
		if item.Bad {
			return "", nil
		}
		durable.Step(ctx, "plain", func(sc durable.StepContext) (string, error) { return "p", nil })
	}
	return "", nil
}

// A ForEach callback inside a for loop: a return goes to the callback's loop, not the outer one.
func callbackInLoop(ctx durable.Context, job Job) (string, error) {
	for _, item := range job.Items {
		lo.ForEach(item.Parts, func(part string, _ int) {
			if part == "" {
				return
			}
			durable.Step(ctx, "part", func(sc durable.StepContext) (string, error) { return part, nil })
		})
		durable.Step(ctx, "item-done", func(sc durable.StepContext) (string, error) { return "i", nil })
	}
	return "", nil
}

func main() { durable.Start(returnsAtDepth) }
