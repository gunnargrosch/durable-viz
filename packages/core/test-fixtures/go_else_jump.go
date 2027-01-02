package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Job struct {
	Ready bool
	Kind  string
	Items []Item
	Done  chan struct{}
	Tick  chan struct{}
}

type Item struct {
	Ready bool
	Kind  string
}

// An else that only continues sends "no" back to the loop, not to End (DV-54).
func elseContinue(ctx durable.Context, job Job) (string, error) {
	for _, item := range job.Items {
		if item.Ready {
			durable.Step(ctx, "run", func(sc durable.StepContext) (string, error) { return "r", nil })
		} else {
			continue
		}
		durable.Step(ctx, "after", func(sc durable.StepContext) (string, error) { return "a", nil })
	}
	return "", nil
}

// An else that only breaks leaves the loop.
func elseBreak(ctx durable.Context, job Job) (string, error) {
	for _, item := range job.Items {
		if item.Ready {
			durable.Step(ctx, "run", func(sc durable.StepContext) (string, error) { return "r", nil })
		} else {
			break
		}
	}
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// A switch in a loop: a bare break leaves the switch, so the step after it still runs,
// and a default that only continues goes back to the loop (DV-55).
func switchInLoop(ctx durable.Context, job Job) (string, error) {
	for _, item := range job.Items {
		switch item.Kind {
		case "a":
			durable.Step(ctx, "do-a", func(sc durable.StepContext) (string, error) { return "a", nil })
			break
		case "b":
			durable.Step(ctx, "do-b", func(sc durable.StepContext) (string, error) { return "b", nil })
		default:
			continue
		}
		durable.Step(ctx, "after-switch", func(sc durable.StepContext) (string, error) { return "s", nil })
	}
	return "", nil
}

// A select with a durable call in each case, and a default (DV-55).
func selectCases(ctx durable.Context, job Job) (string, error) {
	select {
	case <-job.Done:
		durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
	case <-job.Tick:
		durable.Step(ctx, "tick", func(sc durable.StepContext) (string, error) { return "t", nil })
	default:
		durable.Step(ctx, "idle", func(sc durable.StepContext) (string, error) { return "i", nil })
	}
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// A break in a select in a loop leaves the select, not the loop.
func selectInLoop(ctx durable.Context, job Job) (string, error) {
	for range job.Items {
		select {
		case <-job.Done:
			durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
			break
		case <-job.Tick:
			durable.Step(ctx, "tick", func(sc durable.StepContext) (string, error) { return "t", nil })
		}
		durable.Step(ctx, "after-select", func(sc durable.StepContext) (string, error) { return "s", nil })
	}
	return "", nil
}

func main() { durable.Start(elseContinue) }
