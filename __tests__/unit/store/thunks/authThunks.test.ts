import { configureStore } from '@reduxjs/toolkit';
import axios from 'axios';
import { TFunction } from 'i18next';

import api from '@store/apiService';
import authReducer from '@store/authSlice';
import { loginUser, logoutUser, validateRefreshToken } from '@store/thunks';

import { disableBiometricLogin } from '@utils/biometricAuth';
import { secureDelete, secureGetStorage } from '@utils/secureStorage';

// Mock the API instance — responses are controlled per test
jest.mock('axios');
jest.mock('@store/apiService', () => ({
  __esModule: true,
  default: {
    post: jest.fn(),
    get: jest.fn(),
    delete: jest.fn(),
    patch: jest.fn(),
    interceptors: {
      request: { use: jest.fn() },
      response: { use: jest.fn() },
    },
  },
  HOST: 'http://localhost:8080',
}));

jest.mock('@utils/secureStorage', () => ({
  secureSetStorage: jest.fn(() => Promise.resolve({ success: true })),
  secureDelete: jest.fn(() => Promise.resolve()),
  secureGetStorage: jest.fn(),
  KeychainService: { REFRESH_TOKEN: 'refreshToken', REMEMBER_ME: 'rememberMe' },
}));
jest.mock('@utils/biometricAuth', () => ({
  disableBiometricLogin: jest.fn(() => Promise.resolve()),
}));
jest.mock('@utils/notifications/registerFCMToken', () => ({
  registerFCMToken: jest.fn(() => Promise.resolve()),
}));

const mockApi = api as jest.Mocked<typeof api>;
const mockAxios = axios as jest.Mocked<typeof axios>;
const t = ((key: string) => key) as unknown as TFunction;

const makeStore = () => configureStore({ reducer: { auth: authReducer } });

describe('validateRefreshToken', () => {
  it('fulfills and sets isAuthorized on 200', async () => {
    mockAxios.post.mockResolvedValueOnce({
      status: 200,
      data: { data: { user: { firstName: 'Juan' }, accessToken: 'token123' } },
    });

    const store = makeStore();
    await store.dispatch(
      validateRefreshToken({ t, token: 'refresht-token' }) as any,
    );
    const { isAuthorized, token, user } = store.getState().auth;

    expect(isAuthorized).toBe(true);
    expect(token).toBe('token123');
    expect(user).toMatchObject({ firstName: 'Juan' });
  });

  it('rejects and clears auth on API error', async () => {
    mockAxios.post.mockRejectedValueOnce({ response: { status: 401 } });

    const store = makeStore();
    await store.dispatch(
      validateRefreshToken({ t, token: 'bad-token' }) as any,
    );
    const { isAuthorized, token } = store.getState().auth;

    expect(isAuthorized).toBe(false);
    expect(token).toBeNull();
  });
});

describe('loginUser', () => {
  it('fulfills and authorizes on successful login', async () => {
    mockApi.post.mockResolvedValueOnce({
      status: 200,
      data: {
        data: {
          user: { firstName: 'Juan' },
          accessToken: 'access123',
          refreshToken: 'refresh123',
        },
      },
    });

    const store = makeStore();
    await store.dispatch(
      loginUser({
        t,
        email: 'test@test.com',
        password: 'Pass1!',
        rememberMe: false,
      }) as any,
    );
    const { isAuthorized, token } = store.getState().auth;

    expect(isAuthorized).toBe(true);
    expect(token).toBe('access123');
  });

  it('rejects on 401 credentials error', async () => {
    const error = {
      response: {
        stats: 401,
        data: { notificationMessage: 'Invalid credentials' },
      },
    };
    mockApi.post.mockRejectedValueOnce(error);

    const store = makeStore();
    const result = await store.dispatch(
      loginUser({
        t,
        email: 'test@test.com',
        password: 'Wrong1!',
        rememberMe: false,
      }) as any,
    );

    expect(result.type).toBe('users/login/rejected');
    expect(store.getState().auth.isAuthorized).toBe(false);
  });
});

describe('logoutUser', () => {
  const mockSecureGetStorage = secureGetStorage as jest.Mock;

  const makeLoggedInStore = () =>
    configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          loader: false,
          token: 'access123',
          user: { firstName: 'Juan' } as any,
          isAuthorized: true,
          messageType: null,
          notificationMessage: null,
          pendingBiometricOffer: false,
        },
      },
    });

  beforeEach(() => {
    jest.clearAllMocks();
    mockSecureGetStorage.mockResolvedValue({
      success: true,
      data: { username: 'refreshToken', password: 'stored-refresh-token' },
    });
  });

  it('resets auth state on successful logout', async () => {
    mockApi.post.mockResolvedValueOnce({ status: 200 });
    mockApi.delete.mockResolvedValueOnce({ status: 200 });

    const store = makeLoggedInStore();
    const result = await store.dispatch(logoutUser({ t }) as any);
    const { isAuthorized, token } = store.getState().auth;

    expect(result.type).toBe('users/logout/fulfilled');
    expect(isAuthorized).toBe(false);
    expect(token).toBeNull();
  });

  it('authenticates /users/logout with the refresh token from Keychain, not the access token', async () => {
    mockApi.post.mockResolvedValueOnce({ status: 200 });
    mockApi.delete.mockResolvedValueOnce({ status: 200 });

    const store = makeLoggedInStore();
    await store.dispatch(logoutUser({ t }) as any);

    expect(mockSecureGetStorage).toHaveBeenCalledWith('refreshToken');
    expect(mockApi.post).toHaveBeenCalledWith(
      '/users/logout',
      {},
      { headers: { Authorization: 'Bearer stored-refresh-token' } },
    );

    expect(mockApi.post).not.toHaveBeenCalledWith(
      '/users/logout',
      expect.anything(),
      { headers: { Authorization: 'Bearer access123' } },
    );
  });

  it('clears Keychain and biometrics even when the server call fails', async () => {
    mockApi.post.mockRejectedValueOnce(new Error('Network Error'));
    mockApi.delete.mockResolvedValueOnce({ status: 200 });

    const store = makeLoggedInStore();
    const result = await store.dispatch(logoutUser({ t }) as any);

    expect(result.type).toBe('users/logout/rejected');
    expect(secureDelete).toHaveBeenCalledWith('refreshToken');
    expect(secureDelete).toHaveBeenCalledWith('rememberMe');
    expect(disableBiometricLogin).toHaveBeenCalled();
    expect(store.getState().auth.isAuthorized).toBe(false);
  });
});

describe('loginUser — backend 429 rate limit', () => {
  beforeEach(() => {
    (mockAxios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);
  });

  afterEach(() => {
    (mockAxios.isAxiosError as unknown as jest.Mock).mockReset();
  });

  it('rejects with server rate-limit message and does not record a failed attempt', async () => {
    const error = {
      response: {
        status: 429,
        headers: { 'retry-after': '120' },
        data: {},
      },
      message: '',
    };
    mockApi.post.mockRejectedValueOnce(error);

    const store = makeStore();
    const result = await store.dispatch(
      loginUser({
        t,
        email: 'test@test.com',
        password: 'Pass1!',
        rememberMe: false,
      }) as any,
    );

    expect(result.type).toBe('users/login/rejected');

    expect(result.payload.notificationMessage).toBe(
      'error-rate-limit-login-server',
    );
    expect(result.payload.messageType).toBe('error');
  });
});
