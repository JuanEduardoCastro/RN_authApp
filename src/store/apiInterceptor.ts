import { AxiosError } from 'axios';
import { jwtDecode } from 'jwt-decode';

import { setCredentials, setResetCredentials } from '@store/authSlice';

import { CustomJwtPayload } from '@hooks/types';

import {
  KeychainService,
  secureDelete,
  secureGetStorage,
} from '@utils/secureStorage';

import api from './apiService';
import { AppStore } from './store';
import { requestTokenRefresh } from './tokenRefresh';
import { RetryableAxiosRequestConfig } from './types';

let refreshTokenPromise: Promise<string> | null = null;

export const refreshAccessToken = async (store: AppStore): Promise<string> => {
  if (refreshTokenPromise) {
    return refreshTokenPromise;
  }

  refreshTokenPromise = (async () => {
    try {
      const credentials = await secureGetStorage(KeychainService.REFRESH_TOKEN);
      if (
        !credentials.success ||
        !credentials.data?.password ||
        credentials.data.password === 'null'
      ) {
        store.dispatch(setResetCredentials());
        throw new Error('No refresh token available');
      }

      const { accessToken, user } = await requestTokenRefresh(
        credentials.data.password,
      );

      store.dispatch(setCredentials({ token: accessToken, user }));
      return accessToken;
    } catch (error) {
      store.dispatch(setResetCredentials());

      await secureDelete(KeychainService.REFRESH_TOKEN);
      await secureDelete(KeychainService.REMEMBER_ME);

      throw error;
    } finally {
      refreshTokenPromise = null;
    }
  })();
  return refreshTokenPromise;
};

const isNoRefreshEndpoint = (url?: string): boolean => {
  return (
    !!url &&
    (url.includes('/login') ||
      url.includes('-login') ||
      url.includes('/logout') ||
      url.includes('/token/refresh') ||
      url.includes('/create') ||
      url.endsWith('/password'))
  );
};

export const setupInterceptors = (store: AppStore) => {
  api.interceptors.request.use(
    async config => {
      // Check for access token expire validation
      const state = store.getState();
      const token = state.auth.token;

      const skipValidation =
        config.url?.includes('/login') ||
        config.url?.includes('-login') ||
        config.url?.includes('/logout') ||
        config.url?.includes('/check-email') ||
        config.url?.includes('/reset-password') ||
        config.url?.includes('/token/refresh') ||
        config.url?.includes('/create') ||
        config.url?.includes('/device-token') ||
        config.url?.endsWith('/password');

      if (skipValidation) {
        return config;
      }

      if (!token) {
        return Promise.reject(
          new Error('Requeste cancelled: no access token.'),
        );
      }

      try {
        const decode = jwtDecode<CustomJwtPayload>(token);
        const now = Date.now();
        const expiresAt = (decode.exp || 0) * 1000;
        const bufferTime = 5 * 60 * 1000; // 5 minutes
        const isExpiredOrExpiresSoon = expiresAt - bufferTime < now;

        if (isExpiredOrExpiresSoon) {
          if (refreshTokenPromise) {
            const newToken = await refreshTokenPromise;
            if (config.headers) {
              config.headers.Authorization = `Bearer ${newToken}`;
            }
            return config;
          }

          const newToken = await refreshAccessToken(store);

          if (config.headers) {
            config.headers.Authorization = `Bearer ${newToken}`;
          }
          return config;
        }
        return config;
      } catch (error) {
        __DEV__ &&
          console.log(
            'XX -> apiInterceptor.ts:123 -> setupInterceptors -> Error validating token expiration: ',
            error,
          );
        return config;
      }
    },
    error => Promise.reject(error),
  );

  api.interceptors.response.use(
    response => response,
    async (error: AxiosError) => {
      const originalRequest = error.config;

      // Check for 401 Unauthorized and ensure it's not a retry request
      if (
        error.response?.status === 401 &&
        originalRequest &&
        !isNoRefreshEndpoint(originalRequest.url) &&
        !(originalRequest as RetryableAxiosRequestConfig)._retry
      ) {
        (originalRequest as RetryableAxiosRequestConfig)._retry = true;

        if (refreshTokenPromise) {
          try {
            const newToken = await refreshTokenPromise;
            if (originalRequest.headers) {
              originalRequest.headers.Authorization = `Bearer ${newToken}`;
            }
            return api(originalRequest);
          } catch (refreshError) {
            return Promise.reject(refreshError);
          }
        }

        try {
          const newToken = await refreshAccessToken(store);

          if (originalRequest.headers) {
            originalRequest.headers.Authorization = `Bearer ${newToken}`;
          }
          return api(originalRequest);
        } catch (refreshError) {
          return Promise.reject(refreshError);
        }
      }

      return Promise.reject(error);
    },
  );
};
