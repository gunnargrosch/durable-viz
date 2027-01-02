package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Rack struct {
	Hot  bool
	Kind string
}

// `break Pick` from a loop in a case leaves the switch, not only the loop. The switch has no other case with
// durable work: the graph sends a `break` to the node after the loop body, which is right only then (see the DV-52 log).
func outOfLoop(ctx durable.Context, racks []Rack, mode string) (string, error) {
Pick:
	switch mode {
	case "scan":
		for _, rack := range racks {
			if rack.Hot {
				break Pick
			}
			durable.Step(ctx, "probe", func(sc durable.StepContext) (string, error) { return "p", nil })
		}
	}
	return durable.Step(ctx, "after", func(sc durable.StepContext) (string, error) { return "a", nil })
}

// Two loops in between: `break Pick` leaves both.
func outOfTwoLoops(ctx durable.Context, racks [][]Rack, mode string) (string, error) {
Pick:
	switch mode {
	case "scan":
		for _, row := range racks {
			for _, rack := range row {
				if rack.Hot {
					break Pick
				}
				durable.Step(ctx, "inspect", func(sc durable.StepContext) (string, error) { return "i", nil })
			}
		}
	}
	return durable.Step(ctx, "report", func(sc durable.StepContext) (string, error) { return "r", nil })
}

func main() { durable.Start(outOfLoop) }
