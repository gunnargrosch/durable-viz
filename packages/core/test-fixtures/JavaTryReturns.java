public class JavaTryReturns extends DurableHandler<Map<String, Object>, Map<String, Object>> {
    @Override
    public Map<String, Object> handleRequest(Map<String, Object> input, DurableContext context) {
        try {
            context.step("resolve-incident", String.class, s -> "a");
            return Map.of("status", "ok");
        } catch (CallbackException e) {
            context.step("resolve-unacknowledged", String.class, s -> "b");
        }
        return Map.of("status", "late");
    }
}
