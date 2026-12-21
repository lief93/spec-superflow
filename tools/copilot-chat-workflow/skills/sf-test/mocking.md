# When to Mock

**The repo overrides:** If existing sibling tests in the target test directory / source set establish a specific layer seam (for example, UI-layer tests driving a screen against a mocked/fake state holder while unit-layer tests exercise the real state holder and domain logic), follow that suite's established seam.

Otherwise, mock at **system boundaries** only:

- External APIs (network/RPC endpoints, payment, email, etc.)
- Databases (prefer in-memory or local test stand-in when available)
- Time / randomness
- File system (when an in-memory stand-in is not used)

Don't mock:

- The subject under test itself
- Your own classes/modules or internal collaborators within that seam
- Anything you control inside that seam

## Designing for Mockability at System Boundaries

At system boundaries, design interfaces that are clean to substitute across production and test/mock adapters:

**1. Inject boundary ports rather than hardwiring external clients inside domain logic**

Pass external boundary ports in at the pre-agreed seam rather than instantiating raw network clients inside domain logic (while keeping existing legacy callers backward-compatible):

```typescript
// Easy to substitute across production & test/mock adapters
function processPayment(order, paymentClient) {
  return paymentClient.charge(order.total);
}

// Hard to test — domain logic hardwires concrete external transport
function processPayment(order) {
  const client = new StripeClient(process.env.STRIPE_KEY);
  return client.charge(order.total);
}
```

**2. Prefer SDK-style per-operation interfaces over generic fetchers or shared catch-all endpoints**

Create specific functions/operations for each distinct external capability instead of multiplexing unrelated operations or cramming unrelated shapes into one endpoint/mock:

```typescript
// GOOD: Each operation is independently mockable with its own dedicated shape
const api = {
  getUser: (id) => fetch(`/users/${id}`),
  getOrders: (userId) => fetch(`/users/${userId}/orders`),
  createOrder: (data) => fetch('/orders', { method: 'POST', body: data }),
};

// BAD: Mocking requires conditional logic inside the mock
const api = {
  fetch: (endpoint, options) => fetch(endpoint, options),
};
```

The SDK approach means:
- Each mock returns one specific shape
- No conditional logic in test setup
- Easier to see which endpoints a test exercises
- Type safety per endpoint
