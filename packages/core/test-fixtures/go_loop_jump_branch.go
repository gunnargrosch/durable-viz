package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Batch struct {
	Records []Record
}

func handler(ctx durable.Context, batch Batch) (string, error) {
	for _, record := range batch.Records {
		if record.Deleted {
			durable.Step(ctx, "archive", func(sc durable.StepContext) (string, error) { return record.ID, nil })
			continue
		}

		for _, part := range record.Parts {
			if part.Empty {
				continue
			}
			durable.Step(ctx, "upload-part", func(sc durable.StepContext) (string, error) { return part.ID, nil })
		}

		durable.Step(ctx, "index", func(sc durable.StepContext) (string, error) { return record.ID, nil })
	}

	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "done", nil })
}

func main() {
	durable.Start(handler)
}
