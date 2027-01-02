// Example durable function: a short workflow that fans out into parallel checks.
//
// Run: npx durable-viz examples/order_parallel.go --open
package main

import (
	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type OrderEvent struct {
	OrderID string   `json:"orderId"`
	Items   []string `json:"items"`
	Total   float64  `json:"total"`
}

type Confirmation struct {
	Confirmed bool `json:"confirmed"`
	Succeeded int  `json:"succeeded"`
}

type OrderResult struct {
	Status       string       `json:"status"`
	OrderID      string       `json:"orderId"`
	Confirmation Confirmation `json:"confirmation"`
}

func handler(ctx durable.Context, event OrderEvent) (OrderResult, error) {
	order, err := durable.Step(ctx, "validate-order", func(sc durable.StepContext) (OrderEvent, error) {
		return event, nil
	})
	if err != nil {
		return OrderResult{}, err
	}

	checks, err := durable.Parallel(ctx, "run-checks", []durable.Branch[map[string]any]{
		{
			Name: "check-inventory",
			Func: func(branch durable.Context) (map[string]any, error) {
				return durable.Invoke[map[string]any](branch, "check-inventory", "InventoryFunction", map[string]any{"items": order.Items})
			},
		},
		{
			Name: "reserve-payment",
			Func: func(branch durable.Context) (map[string]any, error) {
				return durable.Invoke[map[string]any](branch, "reserve-payment", "PaymentFunction", map[string]any{"total": order.Total})
			},
		},
		{
			Name: "screen-fraud",
			Func: func(branch durable.Context) (map[string]any, error) {
				return durable.Invoke[map[string]any](branch, "screen-fraud", "FraudFunction", map[string]any{"orderId": order.OrderID})
			},
		},
		{
			Name: "quote-shipping",
			Func: func(branch durable.Context) (map[string]any, error) {
				return durable.Invoke[map[string]any](branch, "quote-shipping", "ShippingFunction", map[string]any{"items": order.Items})
			},
		},
	})
	if err != nil {
		return OrderResult{}, err
	}

	confirmation, err := durable.Step(ctx, "confirm-order", func(sc durable.StepContext) (Confirmation, error) {
		return Confirmation{Confirmed: true, Succeeded: checks.SuccessCount()}, nil
	})
	if err != nil {
		return OrderResult{}, err
	}

	return OrderResult{Status: "completed", OrderID: event.OrderID, Confirmation: confirmation}, nil
}

func main() {
	durable.Start(handler)
}
