import { describe, test, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const getAccountMergePreview = vi.fn();
const confirmAccountMerge = vi.fn();
const exchangeOAuthCode = vi.fn();
const toastSuccess = vi.fn();

vi.mock('../api.js', () => {
  const api = { get: vi.fn(), post: vi.fn() };
  return {
    default: api,
    TOKEN_KEY: 'zyxf_token',
    getAccountMergePreview: (...args) => getAccountMergePreview(...args),
    confirmAccountMerge: (...args) => confirmAccountMerge(...args),
    exchangeOAuthCode: (...args) => exchangeOAuthCode(...args),
  };
});

vi.mock('../components/Toast.jsx', () => ({
  toast: { success: (...args) => toastSuccess(...args), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const { default: AccountMergePage } = await import('../pages/AccountMergePage.jsx');
const { AuthProvider } = await import('../auth.jsx');
const { TOKEN_KEY } = await import('../ui.js');

const preview = {
  provider: 'github',
  expires_at: Date.now() + 300000,
  target: {
    display_name: 'Alice',
    avatar_url: null,
    role: 'user',
    identities: [{ provider: 'qq', login: 'alice_qq', display_name: 'Alice QQ', avatar_url: null }],
  },
  source: {
    display_name: 'Bob',
    avatar_url: null,
    role: 'super_admin',
    identities: [{ provider: 'github', login: 'bob_gh', display_name: 'Bob GH', avatar_url: null }],
  },
};

function renderPage(entry) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AuthProvider>
        <Routes>
          <Route path="/account/merge" element={<AccountMergePage />} />
          <Route path="/" element={<div>home-page</div>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('AccountMergePage', () => {
  beforeEach(() => {
    localStorage.clear();
    getAccountMergePreview.mockReset();
    confirmAccountMerge.mockReset();
    exchangeOAuthCode.mockReset();
    toastSuccess.mockReset();
  });

  test('shows both accounts and confirms the merge, then refreshes the session', async () => {
    getAccountMergePreview.mockResolvedValue(preview);
    confirmAccountMerge.mockResolvedValue({ authCode: 'merge_code' });
    exchangeOAuthCode.mockResolvedValue({
      token: 'new_target_token',
      user: { id: 'usr_target', display_name: 'Alice', role: 'super_admin', identities: [] },
    });
    renderPage('/account/merge?ticket=ticket123');

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
    expect(screen.getByText('另一个账户（合并后删除）')).toBeInTheDocument();
    expect(getAccountMergePreview).toHaveBeenCalledWith('ticket123', expect.any(Object));

    fireEvent.click(screen.getByRole('button', { name: '确认合并账户' }));
    await waitFor(() => expect(confirmAccountMerge).toHaveBeenCalledWith('ticket123'));
    await waitFor(() => expect(exchangeOAuthCode).toHaveBeenCalledWith('merge_code'));
    expect(await screen.findByText('home-page')).toBeInTheDocument();
    expect(localStorage.getItem(TOKEN_KEY)).toBe('new_target_token');
    expect(toastSuccess).toHaveBeenCalledWith('账户已合并');
  });

  test('shows an error and stays on the page when confirmation fails', async () => {
    getAccountMergePreview.mockResolvedValue(preview);
    confirmAccountMerge.mockRejectedValue(new Error('合并请求已失效，请重新发起绑定'));
    renderPage('/account/merge?ticket=ticket123');

    fireEvent.click(await screen.findByRole('button', { name: '确认合并账户' }));
    expect(await screen.findByText('合并请求已失效，请重新发起绑定')).toBeInTheDocument();
    expect(exchangeOAuthCode).not.toHaveBeenCalled();
    expect(screen.queryByText('home-page')).not.toBeInTheDocument();
  });

  test('shows the invalid message when the ticket is missing', async () => {
    renderPage('/account/merge');
    expect(await screen.findByText('合并请求已失效或无权访问，请重新发起绑定')).toBeInTheDocument();
    expect(getAccountMergePreview).not.toHaveBeenCalled();
  });
});
