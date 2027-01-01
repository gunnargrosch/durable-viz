public class JavaTryReturnsGuard extends DurableHandler<Map<String, Object>, Map<String, Object>> {
    @Override
    public Map<String, Object> handleRequest(Map<String, Object> input, DurableContext context) {
        try {
            context.step("charge", String.class, s -> "a");
            return Map.of("status", "ok");
        } catch (StepFailedException e) {
            return Map.of("status", "failed");
        }
    }
}
