# When to Mock

Mock at **system boundaries** only:

- External APIs (network/RPC endpoints, payment, email, etc.)
- Databases (prefer in-memory or local test stand-in when available)
- Time / randomness
- File system (when an in-memory stand-in is not used)

Don't mock:

- Your own domain classes, state models, or reducers
- Internal collaborators
- The class / ViewModel / module under test itself
- Anything you control in-process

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

// BAD: Generic catch-all or piggybacking unrelated data onto another endpoint's mock
const api = {
  fetch: (endpoint, options) => fetch(endpoint, options),
};
```

The per-operation SDK/Port approach means:
- Each operation and mock returns **one specific, cohesive shape**
- Existing endpoints' wire DTOs and mock fixtures are never polluted with unrelated feature data
- No conditional branching inside test/mock setup
- Clear visibility into which external operations a feature or test exercises
- Type safety per operation/endpoint
