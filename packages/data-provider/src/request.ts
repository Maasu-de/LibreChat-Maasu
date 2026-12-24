/* eslint-disable @typescript-eslint/no-explicit-any */
import axios, { AxiosRequestConfig } from 'axios';
import type * as t from './types';
import { redirectMCPFrameToLogin } from './frame';
import { setTokenHeader } from './headers-helpers';
import * as endpoints from './api-endpoints';

async function _get<T>(url: string, options?: RequestConfig): Promise<T> {
  const response = await axios.get(url, { ...options });
  return response.data;
}

async function _getResponse<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  return await axios.get(url, { ...options });
}

async function _post(url: string, data?: any, options?: RequestConfig) {
  const response = await axios.post(url, JSON.stringify(data), {
    ...options,
    headers: { ...options?.headers, 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _postMultiPart(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
}

async function _postTTS(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
    responseType: 'arraybuffer',
  });
  return response.data;
}

async function _put(url: string, data?: any) {
  const response = await axios.put(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _delete<T>(url: string): Promise<T> {
  const response = await axios.delete(url);
  return response.data;
}

async function _deleteWithOptions<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.delete(url, { ...options });
  return response.data;
}

async function _patch(url: string, data?: any) {
  const response = await axios.patch(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

const AUTH_RECOVERY_EVENT = 'authRecovery';
const AUTH_REDIRECT_EVENT = 'authRedirectStarted';
const AUTH_REDIRECT_STORAGE_KEY = 'librechat.auth.redirect.startedAt';
const AUTH_REDIRECT_DEDUPE_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 2 * 60 * 1000;
const GATEWAY_AUTHENTICATION_REQUIRED = 'AUTHENTICATION_REQUIRED';

type RequestConfig = AxiosRequestConfig & { optionalAuth?: boolean; _authRecovery?: boolean };
type RetryableAxiosRequestConfig = RequestConfig & { _retry?: boolean };

type AuthRecoveryState = {
  lastRedirectStartedAt: number;
  refreshPromise: Promise<string | null> | null;
  gatewayReloadStarted?: boolean;
};

type GatewayErrorResponse = { status?: number; data?: { code?: string } };

type AuthRecoveryWindow = Window & {
  __librechatAuthRecovery?: AuthRecoveryState;
};

const refreshToken = (retry?: boolean): Promise<t.TRefreshTokenResponse | undefined> =>
  _post(endpoints.refreshToken(retry));

const SHARE_PAGE_PATH_REGEX = /^\/share\/[^/]+\/?$/;
const SHARED_MESSAGES_PATH_REGEX = /^\/api\/share\/[^/]+$/;

const normalizePathname = (pathname: string) =>
  pathname.startsWith('/') ? pathname : `/${pathname}`;

const stripBasePath = (pathname: string) => {
  const normalizedPathname = normalizePathname(pathname);
  const baseUrl = endpoints.apiBaseUrl();
  if (!baseUrl) {
    return normalizedPathname;
  }

  const normalizedBaseUrl = normalizePathname(baseUrl);
  if (
    normalizedPathname === normalizedBaseUrl ||
    normalizedPathname.startsWith(`${normalizedBaseUrl}/`)
  ) {
    return normalizedPathname.slice(normalizedBaseUrl.length) || '/';
  }
  return normalizedPathname;
};

const isSharePage = () => SHARE_PAGE_PATH_REGEX.test(stripBasePath(window.location.pathname));

const isOptionalShareAuth = (config?: RequestConfig) =>
  typeof window !== 'undefined' && config?.optionalAuth === true && isSharePage();

const getRequestPathname = (url?: string) => {
  if (typeof url !== 'string') {
    return '';
  }
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? '';
  }
};

/**
 * Requests the client sends on its own timer. Refreshing before them would keep
 * the central Keycloak session alive in an idle tab, so only user activity
 * extends it.
 */
const isPassiveRequest = (url?: string) => {
  const pathname = getRequestPathname(url);
  return pathname === endpoints.health() || pathname === endpoints.gatewaySession();
};

const isSharedMessagesRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'get' &&
  SHARED_MESSAGES_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

const dispatchTokenUpdatedEvent = (token: string, optionalShareAuth = false) => {
  setTokenHeader(token);
  clearAuthRedirectStartedAt();
  window.dispatchEvent(
    Object.assign(new CustomEvent('tokenUpdated', { detail: token }), { optionalShareAuth }),
  );
};

const getAuthRecoveryState = (): AuthRecoveryState => {
  const browserWindow = window as AuthRecoveryWindow;
  browserWindow.__librechatAuthRecovery ??= {
    lastRedirectStartedAt: 0,
    refreshPromise: null,
  };
  return browserWindow.__librechatAuthRecovery;
};

const getAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  try {
    const startedAt = window.localStorage.getItem(AUTH_REDIRECT_STORAGE_KEY);
    const storedStartedAt = startedAt != null ? Number(startedAt) : 0;
    const finiteStartedAt = Number.isFinite(storedStartedAt) ? storedStartedAt : 0;
    return Math.max(finiteStartedAt, state.lastRedirectStartedAt);
  } catch {
    return state.lastRedirectStartedAt;
  }
};

const setAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  state.lastRedirectStartedAt = Date.now();
  try {
    window.localStorage.setItem(AUTH_REDIRECT_STORAGE_KEY, String(state.lastRedirectStartedAt));
  } catch {
    // localStorage can be blocked in embedded/private contexts.
  }
};

const clearAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  state.lastRedirectStartedAt = 0;
  try {
    window.localStorage.removeItem(AUTH_REDIRECT_STORAGE_KEY);
  } catch {
    // Ignore unavailable storage.
  }
};

const isAuthRedirectInProgress = () => {
  const startedAt = getAuthRedirectStartedAt();
  return (
    Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < AUTH_REDIRECT_DEDUPE_MS
  );
};

const dispatchAuthRecoveryEvent = (state: 'started' | 'finished') => {
  window.dispatchEvent(new CustomEvent(AUTH_RECOVERY_EVENT, { detail: { state } }));
};

const setRequestAuthorizationHeader = (config: AxiosRequestConfig, token: string) => {
  const headers = (config.headers ?? {}) as Record<string, string>;
  headers['Authorization'] = `Bearer ${token}`;
  config.headers = headers;
};

const isAuthRecoveryEndpoint = (url?: string) =>
  url?.includes('/api/auth/2fa') === true ||
  url?.includes('/api/auth/logout') === true ||
  url?.includes('/api/auth/refresh') === true;

const startAuthRecovery = (retryRefresh?: boolean, optionalShareAuth = false) => {
  const state = getAuthRecoveryState();
  if (state.refreshPromise) {
    return state.refreshPromise;
  }

  dispatchAuthRecoveryEvent('started');
  state.refreshPromise = _post(endpoints.refreshToken(retryRefresh), undefined, {
    _authRecovery: true,
  })
    .then((response: t.TRefreshTokenResponse | undefined) => {
      const token = response?.token ?? '';
      if (!token) {
        return null;
      }
      dispatchTokenUpdatedEvent(token, optionalShareAuth);
      return token;
    })
    .finally(() => {
      state.refreshPromise = null;
      dispatchAuthRecoveryEvent('finished');
    });

  return state.refreshPromise;
};

/**
 * The governance SSO gateway answers background requests with this 401 once the
 * central session has ended. A refresh would be rejected the same way.
 */
const isGatewaySessionEnded = (response?: GatewayErrorResponse) =>
  response?.status === 401 && response.data?.code === GATEWAY_AUTHENTICATION_REQUIRED;

/**
 * Reloading turns the next request into a page load, which the gateway redirects
 * to its login page with this page as returnTo. Kept in memory rather than in
 * localStorage so it cannot suppress the login redirect after signing in again.
 */
const reloadForGatewaySignInOnce = () => {
  const state = getAuthRecoveryState();
  if (state.gatewayReloadStarted) {
    return;
  }
  state.gatewayReloadStarted = true;
  if (redirectMCPFrameToLogin()) {
    return;
  }
  window.location.reload();
};

const redirectToLoginOnce = () => {
  if (isAuthRedirectInProgress()) {
    return;
  }

  if (redirectMCPFrameToLogin()) {
    return;
  }

  const href = endpoints.apiBaseUrl() + endpoints.buildLoginRedirectUrl();
  setAuthRedirectStartedAt();
  window.dispatchEvent(new CustomEvent(AUTH_REDIRECT_EVENT, { detail: { href } }));
  window.location.href = href;
};

const getBearerToken = () => {
  const authorization = axios.defaults.headers.common['Authorization'];
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return null;
  }
  return authorization.slice('Bearer '.length);
};

const getJwtExpiryMs = (token: string) => {
  const payload = token.split('.')[1];
  if (!payload) {
    return null;
  }

  try {
    const normalizedPayload = payload.replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = normalizedPayload.padEnd(
      normalizedPayload.length + ((4 - (normalizedPayload.length % 4)) % 4),
      '=',
    );
    const decodedPayload = JSON.parse(window.atob(paddedPayload)) as { exp?: number };
    return typeof decodedPayload.exp === 'number' ? decodedPayload.exp * 1000 : null;
  } catch {
    return null;
  }
};

const shouldRefreshBeforeRequest = (url?: string) => {
  if (isAuthRecoveryEndpoint(url) || isPassiveRequest(url) || isAuthRedirectInProgress()) {
    return false;
  }

  const token = getBearerToken();
  if (!token) {
    return false;
  }

  const expiresAt = getJwtExpiryMs(token);
  if (expiresAt == null) {
    return false;
  }

  const timeUntilExpiry = expiresAt - Date.now();
  return timeUntilExpiry > 0 && timeUntilExpiry <= TOKEN_REFRESH_BUFFER_MS;
};

function recoverRequiredAuth(recovery: Promise<string | null>) {
  return recovery.catch((error) => {
    if (isGatewaySessionEnded(error.response) && axios.defaults.headers.common['Authorization']) {
      reloadForGatewaySignInOnce();
    }
    throw error;
  });
}

/** Run a shared-view read with at most one renewal, including its proactive renewal. */
async function withOptionalShareAuth<T>(
  read: (options: { optionalAuth: true; signal?: AbortSignal }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const options = { optionalAuth: true as const, signal };
  const renew = () => startAuthRecovery(false, true).catch(() => null);
  const renewing = getAuthRecoveryState().refreshPromise != null || shouldRefreshBeforeRequest();
  if (renewing && !(await renew())) {
    throw new Error('Shared viewer authentication could not be renewed');
  }

  signal?.throwIfAborted();
  try {
    return await read(options);
  } catch (error) {
    if (
      renewing ||
      !axios.isAxiosError(error) ||
      error.response?.status !== 401 ||
      isGatewaySessionEnded(error.response) ||
      isAuthRedirectInProgress()
    ) {
      throw error;
    }
    signal?.throwIfAborted();
    if (!(await renew())) {
      throw error;
    }
    signal?.throwIfAborted();
    return read(options);
  }
}

if (typeof window !== 'undefined') {
  axios.interceptors.request.use(async (config) => {
    if (isOptionalShareAuth(config)) {
      return config;
    }
    const state = getAuthRecoveryState();
    if (state.refreshPromise && !isAuthRecoveryEndpoint(config.url)) {
      const token = await state.refreshPromise.catch(() => null);
      if (token) {
        setRequestAuthorizationHeader(config, token);
      }
      return config;
    }

    if (!shouldRefreshBeforeRequest(config.url)) {
      return config;
    }

    const token = await recoverRequiredAuth(startAuthRecovery(false)).catch(() => null);
    if (token) {
      setRequestAuthorizationHeader(config, token);
    }
    return config;
  });

  axios.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config as RetryableAxiosRequestConfig | undefined;
      if (!error.response) {
        return Promise.reject(error);
      }
      if (!originalRequest) {
        return Promise.reject(error);
      }
      if (originalRequest._authRecovery || isOptionalShareAuth(originalRequest)) {
        return Promise.reject(error);
      }

      /** A cleared Authorization header means logout is navigating away already */
      if (isGatewaySessionEnded(error.response)) {
        if (axios.defaults.headers.common['Authorization']) {
          reloadForGatewaySignInOnce();
        }
        return Promise.reject(error);
      }

      const isRefreshRequest = originalRequest.url?.includes('/api/auth/refresh') === true;
      if (isAuthRecoveryEndpoint(originalRequest.url) && !isRefreshRequest) {
        return Promise.reject(error);
      }

      if (isRefreshRequest && getAuthRecoveryState().refreshPromise) {
        return Promise.reject(error);
      }

      /** Protected share data can recover without an existing bearer token. */
      if (
        !axios.defaults.headers.common['Authorization'] &&
        !(isSharePage() && isSharedMessagesRequest(originalRequest.url, originalRequest.method))
      ) {
        return Promise.reject(error);
      }

      if (isAuthRedirectInProgress()) {
        return Promise.reject(error);
      }

      if (error.response.status === 401 && !originalRequest._retry) {
        const hasActiveRecovery = getAuthRecoveryState().refreshPromise != null;
        if (!hasActiveRecovery) {
          console.warn('401 error, refreshing token');
        }
        originalRequest._retry = true;

        try {
          const token = await recoverRequiredAuth(
            // An initial 401 from the refresh endpoint can otherwise leave a blank screen.
            startAuthRecovery(isRefreshRequest),
          );

          if (token) {
            setRequestAuthorizationHeader(originalRequest, token);
            return await axios(originalRequest);
          }

          redirectToLoginOnce();
          return Promise.reject(error);
        } catch (err) {
          return Promise.reject(err);
        }
      }

      return Promise.reject(error);
    },
  );
}

export default {
  get: _get,
  getResponse: _getResponse,
  post: _post,
  postMultiPart: _postMultiPart,
  postTTS: _postTTS,
  put: _put,
  delete: _delete,
  deleteWithOptions: _deleteWithOptions,
  patch: _patch,
  isOptionalShareAuth,
  withOptionalShareAuth,
  refreshToken,
  dispatchTokenUpdatedEvent,
};
