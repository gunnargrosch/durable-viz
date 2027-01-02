// Example durable function: order processing workflow.
//
// Run: npx durable-viz examples/order_workflow.go --open
package main

import (
	"fmt"
	"log"
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type OrderEvent struct {
	OrderID string   `json:"orderId"`
	Items   []string `json:"items"`
	Total   float64  `json:"total"`
}

type ApprovalResult struct {
	Approved bool   `json:"approved"`
	Notes    string `json:"notes"`
}

type Shipment struct {
	Shipped    bool   `json:"shipped"`
	TrackingID string `json:"trackingId"`
}

type OrderResult struct {
	Status   string    `json:"status"`
	OrderID  string    `json:"orderId"`
	Notes    string    `json:"notes,omitempty"`
	Shipment *Shipment `json:"shipment,omitempty"`
}

func handler(ctx durable.Context, event OrderEvent) (OrderResult, error) {
	// Validate and enrich the order
	order, err := durable.Step(ctx, "validate-order", func(sc durable.StepContext) (OrderEvent, error) {
		return event, nil
	})
	if err != nil {
		return OrderResult{}, err
	}

	// Check inventory and reserve payment in parallel
	results, err := durable.Parallel(ctx, "prepare-order", []durable.Branch[map[string]any]{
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
	})
	if err != nil {
		return OrderResult{}, err
	}

	// Synthesize preparation results
	if _, err := durable.Step(ctx, "review-results", func(sc durable.StepContext) (int, error) {
		return results.SuccessCount(), nil
	}); err != nil {
		return OrderResult{}, err
	}

	// High-value orders need manager approval
	if event.Total > 5000 {
		approval, err := durable.WaitForCallback[ApprovalResult](ctx, "manager-approval", func(sc durable.StepContext, callbackID string) error {
			log.Printf("Awaiting approval for %s: %s", event.OrderID, callbackID)
			return nil
		}, durable.WithCallbackTimeout(24*time.Hour), durable.WithCallbackSerdes(durable.JSONSerdes))
		if err != nil {
			return OrderResult{}, err
		}

		if !approval.Approved {
			return OrderResult{Status: "rejected", OrderID: event.OrderID, Notes: approval.Notes}, nil
		}
	}

	// Fulfill the order
	shipment, err := durable.Step(ctx, "fulfill-order", func(sc durable.StepContext) (Shipment, error) {
		return Shipment{Shipped: true, TrackingID: fmt.Sprintf("TRK-%s", event.OrderID)}, nil
	})
	if err != nil {
		return OrderResult{}, err
	}

	return OrderResult{Status: "completed", OrderID: event.OrderID, Shipment: &shipment}, nil
}

func main() {
	durable.Start(handler)
}
