public class JavaTryNoDurable extends DurableHandler<Map<String, Object>, Map<String, Object>> {
    @Override
    public Map<String, Object> handleRequest(Map<String, Object> input, DurableContext context) {
        Map<String, Object> body;
        try {
            body = mapper.readValue(input.get("body"), Map.class);
        } catch (IOException e) {
            return Map.of("status", "bad");
        }
        context.step("work", String.class, s -> "a");
        return Map.of();
    }
}
