package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Region struct {
	Sites []Site
}

type Site struct {
	Racks []Rack
}

type Rack struct {
	Hot    bool
	Broken bool
	Bulk   bool
	Kind   string
}

// Guards two and one loops out: `continue Outer` from the innermost loop, `break Middle` from it too.
func deep(ctx durable.Context, regions []Region) (string, error) {
Outer:
	for _, region := range regions {
	Middle:
		for _, site := range region.Sites {
			for _, rack := range site.Racks {
				if rack.Hot {
					continue Outer
				}
				if rack.Broken {
					break Middle
				}
				durable.Step(ctx, "probe", func(sc durable.StepContext) (string, error) { return "p", nil })
			}
			durable.Step(ctx, "site-done", func(sc durable.StepContext) (string, error) { return "s", nil })
		}
		durable.Step(ctx, "region-done", func(sc durable.StepContext) (string, error) { return "r", nil })
	}
	return "", nil
}

// A branch with durable work that ends with `continue Outer`, and an else that only breaks the outer loop.
func branches(ctx durable.Context, sites []Site) (string, error) {
Outer:
	for _, site := range sites {
		for _, rack := range site.Racks {
			if rack.Bulk {
				durable.Step(ctx, "bulk", func(sc durable.StepContext) (string, error) { return "b", nil })
				continue Outer
			} else if rack.Hot {
				durable.Step(ctx, "cool", func(sc durable.StepContext) (string, error) { return "c", nil })
			} else {
				break Outer
			}
			durable.Step(ctx, "rack", func(sc durable.StepContext) (string, error) { return "r", nil })
		}
	}
	return "", nil
}

// A label on a switch: `break Pick` leaves the switch and the loop goes on. `continue Outer` in a case of
// a switch in an inner loop jumps to the outer loop.
func labeledSwitch(ctx durable.Context, sites []Site) (string, error) {
Outer:
	for _, site := range sites {
		for _, rack := range site.Racks {
		Pick:
			switch rack.Kind {
			case "cold":
				durable.Step(ctx, "chill", func(sc durable.StepContext) (string, error) { return "c", nil })
				break Pick
			case "skip":
				continue Outer
			default:
				durable.Step(ctx, "other", func(sc durable.StepContext) (string, error) { return "o", nil })
			}
			durable.Step(ctx, "after-pick", func(sc durable.StepContext) (string, error) { return "a", nil })
		}
	}
	return "", nil
}

// A labeled select with a guard that leaves it.
func labeledSelect(ctx durable.Context, sites []Site, done chan struct{}) (string, error) {
	for _, site := range sites {
	Wait:
		select {
		case <-done:
			durable.Step(ctx, "stop", func(sc durable.StepContext) (string, error) { return "s", nil })
			break Wait
		default:
			durable.Step(ctx, "go-on", func(sc durable.StepContext) (string, error) { return "g", nil })
		}
		durable.Step(ctx, "next-site", func(sc durable.StepContext) (string, error) { return site.Racks[0].Kind, nil })
	}
	return "", nil
}

// Labeled loops in a child context, and in a branch of a parallel: the labels name loops inside them.
func inChildren(ctx durable.Context, sites []Site) (string, error) {
	durable.RunInChildContext(ctx, "scan", func(c durable.Context) (string, error) {
	Outer:
		for _, site := range sites {
			for _, rack := range site.Racks {
				if rack.Hot {
					continue Outer
				}
				durable.Step(c, "scan-rack", func(sc durable.StepContext) (string, error) { return "r", nil })
			}
		}
		return "", nil
	})
	durable.Parallel(ctx, "fan", []durable.Branch[string]{
		{Name: "left", Func: func(c durable.Context) (string, error) {
		Outer:
			for _, site := range sites {
				for _, rack := range site.Racks {
					if rack.Broken {
						break Outer
					}
					durable.Step(c, "left-rack", func(sc durable.StepContext) (string, error) { return "l", nil })
				}
			}
			return "", nil
		}},
		{Name: "right", Func: func(c durable.Context) (string, error) {
			return durable.Step(c, "right-step", func(sc durable.StepContext) (string, error) { return "r", nil })
		}},
	})
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

func main() { durable.Start(deep) }
