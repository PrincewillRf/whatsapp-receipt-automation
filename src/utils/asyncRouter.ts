import { Router, type RequestHandler } from 'express';

/**
 * Express 4 does not forward rejected promises from async handlers to the
 * error middleware. This factory wraps `get/post/put/patch/delete` so any
 * thrown/rejected error is passed to `next(err)` instead of hanging the
 * request or becoming an unhandled rejection.
 */
export function createAsyncRouter(): Router {
  const router = Router();
  const methods = ['get', 'post', 'put', 'patch', 'delete'] as const;

  for (const method of methods) {
    const original = router[method].bind(router);
    (router as unknown as Record<string, unknown>)[method] = (
      routePath: string,
      ...handlers: Array<RequestHandler | ((...args: unknown[]) => Promise<unknown>)>
    ) => {
      const wrapped = handlers.map((handler) => {
        if (typeof handler !== 'function') return handler as RequestHandler;
        const wrappedHandler: RequestHandler = (req, res, next) => {
          try {
            return Promise.resolve(
              (handler as (...a: unknown[]) => unknown)(req, res, next)
            ).catch(next);
          } catch (err) {
            next(err);
            return undefined;
          }
        };
        return wrappedHandler;
      });
      return original(routePath, ...(wrapped as RequestHandler[]));
    };
  }

  return router;
}
