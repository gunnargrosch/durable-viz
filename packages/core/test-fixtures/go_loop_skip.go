package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Batch struct {
	Records []Record
	Pages   int
}

func handler(ctx durable.Context, batch Batch) (string, error) {
	for _, record := range batch.Records {
		validation, err := durable.Step(ctx, "validate", func(sc durable.StepContext) (Validation, error) {
			return check(record), nil
		})
		if err != nil {
			return "", err
		}

		if validation.Skip {
			continue
		}

		durable.Step(ctx, "enrich", func(sc durable.StepContext) (string, error) { return record.ID, nil })
		durable.Step(ctx, "notify", func(sc durable.StepContext) (string, error) { return record.ID, nil })
	}

	for i := 0; i < batch.Pages; i++ {
		page, _ := durable.Step(ctx, "fetch-page", func(sc durable.StepContext) (Page, error) { return fetch(i), nil })
		if page.IsLast {
			break
		}
		durable.Step(ctx, "store-page", func(sc durable.StepContext) (string, error) { return "ok", nil })
	}

	return "done", nil
}

func main() {
	durable.Start(handler)
}
