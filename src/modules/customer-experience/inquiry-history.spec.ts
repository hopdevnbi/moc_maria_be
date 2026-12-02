import type { DataSource } from 'typeorm';
import type { AuthUserContext } from '../identity/identity.types';
import type { KtvChatService } from '../ktv-chat/ktv-chat.service';
import type { AdminAlertsService } from '../admin-alerts/admin-alerts.service';
import type { ZaloAlertsService } from '../zalo-alerts/zalo-alerts.service';
import { CustomerExperienceService } from './experience.service';

describe('personal inquiry history cursor pagination', () => {
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]]>();
  const service = new CustomerExperienceService(
    { query } as unknown as DataSource,
    {} as KtvChatService,
    {} as AdminAlertsService,
    {} as ZaloAlertsService,
  );
  const actor = { id: 'my-user', roles: ['SUPER_ADMIN'] } as AuthUserContext;
  const row = (
    n: number,
  ): {
    key: string;
    value: {
      id: string;
      customerId: string;
      createdAt: string;
      signature: string;
      providerUserId: string;
    };
  } => {
    const id = String(n).padStart(64, '0');
    return {
      key: 'mocmaria.inquiry.' + id,
      value: {
        id,
        customerId: actor.id,
        createdAt: '2026-12-02T01:00:00.000Z',
        signature: 'private',
        providerUserId: 'private',
      },
    };
  };
  beforeEach(() => query.mockReset());

  it('reads six rows to return five and uses a stable timestamp/key cursor without COUNT or OFFSET', async () => {
    query.mockResolvedValueOnce([6, 5, 4, 3, 2, 1].map(row));
    const first = await service.inquiryHistory(actor);
    expect(first.items).toHaveLength(5);
    expect(first.items[0]).not.toHaveProperty('signature');
    expect(first.items[0]).not.toHaveProperty('providerUserId');
    expect(query).toHaveBeenCalledWith(expect.stringContaining("value->>'customerId'=$1"), [
      actor.id,
    ]);
    expect(query.mock.calls[0][0]).toContain('LIMIT 6');
    expect(query.mock.calls[0][0]).not.toMatch(/COUNT\(|OFFSET/i);
    query.mockResolvedValueOnce([row(1)]);
    const next = await service.inquiryHistory(actor, first.nextCursor!);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining("AND (value->>'createdAt',key) <"),
      [actor.id, row(2).value.createdAt, row(2).key],
    );
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
  });

  it('stops for empty and exactly five rows', async () => {
    query.mockResolvedValueOnce([]);
    expect(await service.inquiryHistory(actor)).toEqual({ items: [], nextCursor: null });
    query.mockResolvedValueOnce([5, 4, 3, 2, 1].map(row));
    expect((await service.inquiryHistory(actor)).nextCursor).toBeNull();
  });

  it('rejects malformed cursors before querying storage', async () => {
    await expect(service.inquiryHistory(actor, 'garbage')).rejects.toThrow('không hợp lệ');
    expect(query).not.toHaveBeenCalled();
  });
});
