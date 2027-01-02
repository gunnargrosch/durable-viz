package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

// DV-40: a map whose item function has no durable operation.
func score(c durable.Context, item string, i int) (int, error) { return len(item), nil }

func handler(ctx durable.Context, in []string) (any, error) {
	_, _ = durable.Map(ctx, "score-inline", in, func(c durable.Context, item string, i int) (int, error) { return len(item), nil })
	_, err := durable.Map(ctx, "score-ref", in, score)
	return nil, err
}

func main() { durable.Start(handler) }
