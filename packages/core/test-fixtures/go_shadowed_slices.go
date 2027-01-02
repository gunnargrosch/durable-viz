package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Job struct {
	IDs   []string
	Extra bool
}

// The same variable name in two functions: each Parallel reads the slice of its own function.
func firstFunction(ctx durable.Context, job Job) (string, error) {
	branches := []durable.Branch[string]{
		{Name: "one", Func: func(c durable.Context) (string, error) {
			return durable.Step(c, "one-step", func(sc durable.StepContext) (string, error) { return "1", nil })
		}},
	}
	return "", durable.Parallel(ctx, "first-fan", branches)
}

func secondFunction(ctx durable.Context, job Job) (string, error) {
	branches := []durable.Branch[string]{
		{Name: "two", Func: func(c durable.Context) (string, error) {
			return durable.Step(c, "two-step", func(sc durable.StepContext) (string, error) { return "2", nil })
		}},
	}
	return "", durable.Parallel(ctx, "second-fan", branches)
}

// A slice declared again in an inner block: the inner Parallel reads the inner slice, the outer one the outer slice.
func shadowedBranches(ctx durable.Context, job Job) (string, error) {
	var branches []durable.Branch[string]
	for _, id := range job.IDs {
		branches = append(branches, durable.Branch[string]{
			Name: "outer-" + id,
			Func: func(c durable.Context) (string, error) {
				return durable.Step(c, "outer-step", func(sc durable.StepContext) (string, error) { return id, nil })
			},
		})
	}
	if job.Extra {
		var branches []durable.Branch[string]
		branches = append(branches, durable.Branch[string]{
			Name: "inner",
			Func: func(c durable.Context) (string, error) {
				return durable.Step(c, "inner-step", func(sc durable.StepContext) (string, error) { return "i", nil })
			},
		})
		durable.Parallel(ctx, "inner-fan", branches)
	}
	durable.Parallel(ctx, "outer-fan", branches)
	return "", nil
}

// The same for futures: the inner All waits on the inner slice, the outer All on the outer one.
func shadowedFutures(ctx durable.Context, job Job) (string, error) {
	var futures []*durable.Future[string]
	for _, id := range job.IDs {
		futures = append(futures, durable.StepAsync(ctx, "outer-fetch", func(sc durable.StepContext) (string, error) { return id, nil }))
	}
	if job.Extra {
		var futures []*durable.Future[string]
		futures = append(futures, durable.StepAsync(ctx, "inner-fetch", func(sc durable.StepContext) (string, error) { return "i", nil }))
		durable.All(ctx, "inner-gather", futures)
	}
	durable.All(ctx, "outer-gather", futures)
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// Two sibling blocks that each declare and wait on their own slice.
func siblingFutures(ctx durable.Context, job Job) (string, error) {
	if job.Extra {
		futures := []*durable.Future[string]{}
		futures = append(futures, durable.StepAsync(ctx, "left-fetch", func(sc durable.StepContext) (string, error) { return "l", nil }))
		durable.Race(ctx, "left-race", futures)
	} else {
		futures := []*durable.Future[string]{}
		futures = append(futures, durable.StepAsync(ctx, "right-fetch", func(sc durable.StepContext) (string, error) { return "r", nil }))
		durable.Race(ctx, "right-race", futures)
	}
	return "", nil
}

func main() { durable.Start(firstFunction) }
