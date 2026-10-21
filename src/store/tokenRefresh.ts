import axios from 'axios';

import { KeychainService, secureSetStorage } from '@utils/secureStorage';

import { HOST } from './apiService';
import { User } from './types';

export interface TokenRefreshResult {
  accessToken: string;
  refreshToken: string;
  user: User;
}

let inFlightRefresh: Promise<TokenRefreshResult> | null = null;

export const requestTokenRefresh = (
  refreshToken: string,
): Promise<TokenRefreshResult> => {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  inFlightRefresh = (async () => {
    try {
      const response = await axios.post(
        `${HOST}/users/token/refresh`,
        {},
        { headers: { Authorization: `Bearer ${refreshToken}` } },
      );

      const result = response.data.data as TokenRefreshResult;

      if (result.refreshToken) {
        const saved = await secureSetStorage(
          'refreshToken',
          result.refreshToken,
          KeychainService.REFRESH_TOKEN,
        );
        if (!saved.success) {
          __DEV__ && console.warn('Failed to save refresh token');
        }
      }
      return result;
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
};
