public class JavaTernary extends DurableHandler<Map<String, Object>, Map<String, Object>> {
    @Override
    public Map<String, Object> handleRequest(Map<String, Object> input, DurableContext context) {
        // Operation only in the else branch
        String id = input.containsKey("id")
                ? (String) input.get("id")
                : context.step("generate-id", String.class, s -> "ID-1");

        // Operation only in the then branch
        String mode = input.isEmpty() ? context.step("default-mode", String.class, s -> "a") : "b";

        // Operation in both branches
        String region = input.containsKey("eu")
                ? context.step("eu-region", String.class, s -> "eu")
                : context.step("us-region", String.class, s -> "us");

        // A ternary inside a call argument and a generic wildcard are not conditions
        Map<String, ?> wild = Map.of();
        String label = String.valueOf(input.isEmpty() ? "a" : "b");
        context.step("last", String.class, s -> "x");
        return Map.of();
    }
}
