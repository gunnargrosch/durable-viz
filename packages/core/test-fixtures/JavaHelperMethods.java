public class JavaHelperMethods extends DurableHandler<Map<String, Object>, Map<String, Object>> {
    @Override
    public Map<String, Object> handleRequest(Map<String, Object> input, DurableContext context) {
        // A helper with a generic return type, called from child contexts and directly
        var paid = context.runInChildContext("pay", Map.class, child -> pay(child, "o1"));
        var shipped = context.runInChildContext("ship", Map.class, child -> {
            return ship(child);
        });
        var direct = audit(context);
        var after = context.step("finish", String.class, s -> "done");
        return Map.of();
    }

    private Map<String, Object> pay(DurableContext child, String id) {
        child.step("authorize", String.class, s -> "ok");
        return child.step("capture", Map.class, s -> Map.of());
    }

    // Calls another helper, which is where the operations are
    private Map<String, Object> ship(DurableContext child) {
        child.wait("pack", Duration.ofSeconds(1));
        return label(child);
    }

    private Map<String, Object> label(DurableContext c) throws RuntimeException {
        return c.step("label", Map.class, s -> Map.of());
    }

    private String audit(DurableContext ctx) {
        return ctx.step("audit", String.class, s -> "a");
    }

    // Recursion stops
    private String loop(DurableContext ctx, int n) {
        ctx.step("again", String.class, s -> "x");
        return loop(ctx, n - 1);
    }

    // No DurableContext: not followed
    private String plain(String value) {
        return value;
    }
}
