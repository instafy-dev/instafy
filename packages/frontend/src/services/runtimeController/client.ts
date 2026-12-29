import {
  controllerBaseUrl,
  readControllerApiError,
  resolveControllerRequestContext,
  runtimeControllerEnabled,
  type ControllerRequestContext,
} from "./core";

export type ControllerSearchParamValue = string | number | boolean | null | undefined;

export interface ControllerJsonRequestOptions {
  path: string;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  accessToken?: string | null;
  requestContext?: ControllerRequestContext;
  searchParams?: Record<string, ControllerSearchParamValue>;
  body?: unknown;
  headers?: HeadersInit;
  signal?: AbortSignal;
  fallbackError: string;
  allowEmptyResponse?: boolean;
}

export type ControllerJsonRequestSuccess<T> = {
  success: true;
  value: T;
  response: Response;
};

export type ControllerJsonRequestFailure = {
  success: false;
  error: string;
  /** The controller's error code, present only when its answer named one. */
  code?: string;
  /** The controller's error details, present only when its answer had any. */
  details?: unknown;
};

export type ControllerJsonRequestResult<T> =
  | ControllerJsonRequestSuccess<T>
  | ControllerJsonRequestFailure;

function buildControllerUrl(
  baseUrl: string,
  path: string,
  searchParams?: Record<string, ControllerSearchParamValue>,
) {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl}${normalizedPath}`);

  if (!searchParams) {
    return url;
  }

  for (const [key, value] of Object.entries(searchParams)) {
    if (value === null || value === undefined) {
      continue;
    }
    const normalized = String(value).trim();
    if (!normalized) {
      continue;
    }
    url.searchParams.set(key, normalized);
  }

  return url;
}

export async function controllerJsonRequest<T>(
  options: ControllerJsonRequestOptions,
): Promise<ControllerJsonRequestResult<T>> {
  if (!options.requestContext && (!runtimeControllerEnabled || !controllerBaseUrl)) {
    return { success: false, error: "Runtime controller is not configured." };
  }

  const requestContext =
    options.requestContext ?? await resolveControllerRequestContext(options.accessToken ?? null);
  if (!requestContext.baseUrl) {
    return { success: false, error: "Runtime controller is not configured." };
  }
  const accessToken = requestContext.accessToken;
  if (!accessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  const url = buildControllerUrl(
    requestContext.baseUrl,
    options.path,
    options.searchParams,
  );
  const headers = new Headers(options.headers);
  headers.set("authorization", `Bearer ${accessToken}`);
  if (!headers.has("accept")) {
    headers.set("accept", "application/json");
  }

  let body: string | undefined;
  if (typeof options.body !== "undefined") {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    body = JSON.stringify(options.body);
  }

  try {
    const response = await fetch(url.toString(), {
      method: options.method ?? (body ? "POST" : "GET"),
      headers,
      body,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!response.ok) {
      const failure = await readControllerApiError(
        response,
        options.fallbackError,
        requestContext,
      );
      // A code and details only when the answer had them, so a failure
      // that named none reads as it always has.
      return {
        success: false,
        error: failure.message,
        ...(failure.code ? { code: failure.code } : {}),
        ...(failure.details !== null && failure.details !== undefined ? { details: failure.details } : {}),
      };
    }

    if (options.allowEmptyResponse && (response.status === 204 || response.headers.get("content-length") === "0")) {
      return {
        success: true,
        value: undefined as T,
        response,
      };
    }

    const text = await response.text();
    if (options.allowEmptyResponse && text.trim().length === 0) {
      return {
        success: true,
        value: undefined as T,
        response,
      };
    }

    return {
      success: true,
      value: JSON.parse(text) as T,
      response,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      error: `${options.fallbackError}: ${message}`,
    };
  }
}
