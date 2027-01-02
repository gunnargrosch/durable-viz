package main

import (
	"errors"
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type Order struct {
	ID    string
	Total int
}

func handler(ctx durable.Context, order Order) (string, error) {
	paymentRetry := durable.MustNewRetryStrategy(durable.RetryConfig{
		MaxAttempts: 5,
		ShouldRetry: func(err error, attempt int) bool {
			if errors.Is(err, errBadRequest) {
				return false
			}
			return attempt < 5
		},
	})

	validated, err := durable.Step(ctx, "validate-order", func(sc durable.StepContext) (Order, error) {
		if order.ID == "" {
			return Order{}, errors.New("missing id")
		}
		if order.Total <= 0 {
			return Order{}, errors.New("bad total")
		}
		return order, nil
	})
	if err != nil {
		return "", err
	}

	charge, err := durable.Step(ctx, "charge", func(sc durable.StepContext) (string, error) {
		return validateCharge(validated)
	}, durable.WithRetry(paymentRetry))

	_, err = durable.Step(ctx, "audit", func(sc durable.StepContext) (string, error) {
		return "ok", nil
	}, durable.WithRetry(durable.MustNewRetryStrategy(durable.RetryConfig{
		MaxAttempts: 3,
		ShouldRetry: func(err error, attempt int) bool {
			if attempt >= 3 {
				return false
			}
			return !errors.Is(err, errBadRequest)
		},
	})))
	if err != nil {
		return "", err
	}

	status, err := durable.WaitForCondition(ctx, "poll-status",
		func(state string, sc durable.StepContext) (string, error) {
			if state == "" {
				return "pending", nil
			}
			return checkStatus(charge)
		},
		durable.WaitForConditionConfig[string]{
			InitialState: "pending",
			WaitStrategy: func(state string, attempt int) durable.WaitDecision {
				if state == "done" {
					return durable.StopPolling()
				}
				if attempt > 5 {
					return durable.StopPolling()
				}
				return durable.ContinuePolling(30 * time.Second)
			},
		})
	if err != nil {
		return "", err
	}

	if status == "failed" {
		return "failed", nil
	}

	return durable.Step(ctx, "ship", func(sc durable.StepContext) (string, error) {
		return "shipped", nil
	})
}

func validateCharge(order Order) (string, error) {
	if order.Total > 10000 {
		return "", errors.New("too large")
	}
	return order.ID, nil
}

func main() {
	durable.Start(handler)
}
