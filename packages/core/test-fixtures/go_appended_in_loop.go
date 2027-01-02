package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Job struct {
	IDs []string
}

// Branches appended in a loop: one dynamic branch for the loop, and one branch written outside it.
func branchesInLoop(ctx durable.Context, job Job) (string, error) {
	var branches []durable.Branch[string]
	branches = append(branches, durable.Branch[string]{
		Name: "prepare",
		Func: func(c durable.Context) (string, error) {
			return durable.Step(c, "prepare-step", func(sc durable.StepContext) (string, error) { return "p", nil })
		},
	})
	for _, id := range job.IDs {
		branches = append(branches, durable.Branch[string]{
			Name: "handle-" + id,
			Func: func(c durable.Context) (string, error) {
				return durable.Step(c, "handle", func(sc durable.StepContext) (string, error) { return id, nil })
			},
		})
	}
	durable.Parallel(ctx, "fan-out", branches)
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// Futures started in a loop and appended: a combinator with one dynamic branch, and no loop of its own.
func futuresInLoop(ctx durable.Context, job Job) (string, error) {
	var futures []*durable.Future[string]
	for _, id := range job.IDs {
		future := durable.StepAsync(ctx, "fetch", func(sc durable.StepContext) (string, error) { return id, nil })
		futures = append(futures, future)
	}
	durable.All(ctx, "gather", futures)
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// The future is started inside the append.
func futuresStartedInAppend(ctx durable.Context, job Job) (string, error) {
	var futures []*durable.Future[string]
	for _, id := range job.IDs {
		durable.Step(ctx, "log", func(sc durable.StepContext) (string, error) { return id, nil })
		futures = append(futures, durable.StepAsync(ctx, "audit", func(sc durable.StepContext) (string, error) { return id, nil }))
	}
	durable.Race(ctx, "first", futures)
	return "", nil
}

func main() { durable.Start(branchesInLoop) }
