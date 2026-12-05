/** Thin HTTP client for the payment gateway. Every call has a timeout; callers decide what a failure means. */
export function createGatewayClient(baseUrl: string) {
  async function call<T>(method: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
    const res = await fetch(baseUrl + path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`gateway ${method} ${path} → ${res.status}`);
    return (await res.json()) as T;
  }
  return {
    createOrder: (b: { attemptId: string; amountPaise: number; callbackUrl: string }) =>
      call<{ gatewayOrderId: string }>("POST", "/orders", b, 3000),
    status: (attemptId: string) =>
      call<{ status: "pending" | "success" | "failed"; gatewayTxnId?: string; amountPaise?: number }>("GET", `/status/${encodeURIComponent(attemptId)}`, undefined, 3000),
    cancel: (attemptId: string) =>
      call<{ status: "cancelled" | "success"; gatewayTxnId?: string; amountPaise?: number }>("POST", `/orders/${encodeURIComponent(attemptId)}/cancel`, {}, 3000),
    refund: (b: { refundId: string; attemptId: string; amountPaise: number }) =>
      call<{ refundId: string; status: "refunded" }>("POST", "/refunds", b, 5000),
  };
}
export type GatewayClient = ReturnType<typeof createGatewayClient>;
