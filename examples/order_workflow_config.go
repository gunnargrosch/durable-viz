// Example durable function: order processing with the config options of each operation.
//
// Run: npx durable-viz examples/order_workflow_config.go --open
package main

import (
	"log"
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
	"github.com/aws/aws-sdk-go-v2/aws"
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

type Reservation struct {
	Item     string `json:"item"`
	Reserved bool   `json:"reserved"`
}

type Payment struct {
	Charged bool    `json:"charged"`
	Total   float64 `json:"total"`
}

type OrderResult struct {
	Status      string         `json:"status"`
	OrderID     string         `json:"orderId"`
	Reserved    int            `json:"reserved"`
	Fulfillment map[string]any `json:"fulfillment"`
	Settlement  bool           `json:"settlement"`
	Payment     Payment        `json:"payment"`
	Shipment    int            `json:"shipment"`
	Packed      bool           `json:"packed"`
	Label       map[string]any `json:"label"`
}

func handler(ctx durable.Context, event OrderEvent) (OrderResult, error) {
	// Validate the order once per attempt, even when the step is retried
	order, err := durable.Step(ctx, "validate-order", func(sc durable.StepContext) (OrderEvent, error) {
		return event, nil
	}, durable.WithSemantics(durable.AtMostOncePerRetry), durable.WithStepSubType("OrderValidation"))
	if err != nil {
		return OrderResult{}, err
	}

	// Reserve each item, four at a time, and tolerate two failures
	reservations, err := durable.Map(ctx, "reserve-items", order.Items, func(ctx durable.Context, item string, index int) (Reservation, error) {
		return durable.Step(ctx, "reserve-item", func(sc durable.StepContext) (Reservation, error) {
			return Reservation{Item: item, Reserved: true}, nil
		})
	}, durable.WithNesting(durable.NestingFlat), durable.WithCompletion(durable.CompletionConfig{
		ToleratedFailureCount: aws.Int(2),
	}), durable.WithMaxConcurrency(4))
	if err != nil {
		return OrderResult{}, err
	}

	// Start fulfillment in another durable function, as a tenant
	fulfillment, err := durable.Invoke[map[string]any](ctx, "start-fulfillment", "tenant-fulfillment",
		map[string]any{"orderId": order.OrderID}, durable.WithTenantID("tenant-abc-123"))
	if err != nil {
		return OrderResult{}, err
	}

	// Settle the ledger in a child context that writes no record of its own
	settlement, err := durable.RunInChildContext(ctx, "settlement", func(child durable.Context) (bool, error) {
		return durable.Step(child, "close-ledger", func(sc durable.StepContext) (bool, error) {
			return true, nil
		})
	}, durable.WithChildVirtual(), durable.WithChildSubType("Settlement"))
	if err != nil {
		return OrderResult{}, err
	}

	// Poll until the shipment is ready
	shipment, err := durable.WaitForCondition(ctx, "await-shipment", func(sc durable.StepContext, polls int) (int, error) {
		return polls + 1, nil
	}, durable.ConditionConfig[int]{
		InitialState: 0,
		WaitStrategy: durable.MustNewWaitStrategy(durable.WaitConfig[int]{
			MaxAttempts:  10,
			InitialDelay: time.Second,
			ShouldContinue: func(polls int) bool {
				return polls < 2
			},
		}),
	})
	if err != nil {
		return OrderResult{}, err
	}

	// Ask a manager to approve, and wait for the answer
	callback, err := durable.CreateCallback[ApprovalResult](ctx, "manager-approval", durable.WithCallbackSerdes(durable.JSONSerdes))
	if err != nil {
		return OrderResult{}, err
	}
	if _, err := durable.Step(ctx, "notify-manager", func(sc durable.StepContext) (bool, error) {
		log.Printf("Awaiting approval for %s: %s", order.OrderID, callback.ID())
		return true, nil
	}); err != nil {
		return OrderResult{}, err
	}
	approval, err := callback.Result(ctx)
	if err != nil {
		return OrderResult{}, err
	}

	// Charge the payment, and run the whole block again when it fails
	payment, err := durable.Retry(ctx, "retry-payment", func(retryCtx durable.Context, attempt int) (Payment, error) {
		return durable.Step(retryCtx, "charge-payment", func(sc durable.StepContext) (Payment, error) {
			return Payment{Charged: true, Total: order.Total}, nil
		})
	}, durable.MustNewRetryStrategy(durable.RetryConfig{MaxAttempts: 3}))
	if err != nil {
		return OrderResult{}, err
	}

	// Pack the order and create its label at the same time
	packed := durable.StepAsync(ctx, "pack-order", func(sc durable.StepContext) (bool, error) {
		return true, nil
	})
	label := durable.InvokeAsync[map[string]any](ctx, "create-label", "ShippingFunction", map[string]any{"orderId": order.OrderID})
	if err := durable.Join(ctx, "await-prepare", []durable.Awaitable{packed, label}); err != nil {
		return OrderResult{}, err
	}
	packedResult, err := packed.Result(ctx)
	if err != nil {
		return OrderResult{}, err
	}
	labelResult, err := label.Result(ctx)
	if err != nil {
		return OrderResult{}, err
	}

	if _, err := durable.Step(ctx, "send-confirmation", func(sc durable.StepContext) (bool, error) {
		return true, nil
	}); err != nil {
		return OrderResult{}, err
	}

	status := "rejected"
	if approval.Approved {
		status = "completed"
	}
	return OrderResult{
		Status:      status,
		OrderID:     order.OrderID,
		Reserved:    reservations.SuccessCount(),
		Fulfillment: fulfillment,
		Settlement:  settlement,
		Payment:     payment,
		Shipment:    shipment,
		Packed:      packedResult,
		Label:       labelResult,
	}, nil
}

func main() {
	durable.Start(handler)
}
