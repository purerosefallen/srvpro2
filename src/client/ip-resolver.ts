import { Atomic, CacheKey, Incr } from 'aragami';
import { Context } from '../app';
import { Client } from './client';
import * as ipaddr from 'ipaddr.js';
import { YGOProCtosDisconnect } from '../utility/ygopro-ctos-disconnect';
import { IpRange, isIpInRanges } from '../utility';

const IP_RESOLVER_TTL = 24 * 60 * 60 * 1000;

class ConnectedIpCountCache {
  @CacheKey()
  ip!: string;

  @Atomic({ scale: 0, onEmpty: 'skip' })
  count = 0;
}

class BadIpCountCache {
  @CacheKey()
  ip!: string;

  @Atomic({ scale: 0, onEmpty: 'skip' })
  count = 0;
}

export class IpResolver {
  private logger = this.ctx.createLogger('IpResolver');
  private trustedProxies: IpRange[] = [];
  private countedIps = new WeakMap<Client, string>();
  private clientUpdates = new WeakMap<Client, Promise<unknown>>();

  constructor(private ctx: Context) {
    const proxies = this.ctx.config.getStringArray('TRUSTED_PROXIES');

    for (const trusted of proxies) {
      try {
        this.trustedProxies.push(ipaddr.parseCIDR(trusted));
      } catch (e: any) {
        this.logger.warn(
          { trusted, err: e.message },
          'Failed to parse trusted proxy',
        );
      }
    }

    this.logger.info(
      { count: this.trustedProxies.length },
      'Trusted proxies initialized',
    );
  }

  async init() {
    this.ctx.middleware(YGOProCtosDisconnect, async (_msg, client, next) => {
      await this.releaseClientIp(client);
      return next();
    });
  }

  toIpv4(ip: string): string {
    if (!ip) return ip;
    if (ip.startsWith('::ffff:')) {
      return ip.slice(7);
    }
    return ip;
  }

  toIpv6(ip: string): string {
    if (!ip) return ip;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      return '::ffff:' + ip;
    }
    return ip;
  }

  isTrustedProxy(ip: string): boolean {
    if (ip.startsWith('::ffff:')) {
      ip = this.toIpv4(ip);
    }
    return isIpInRanges(ip, this.trustedProxies);
  }

  getRealIp(physicalIp: string, xffIp?: string): string {
    if (!xffIp || xffIp === physicalIp) {
      return this.toIpv6(physicalIp);
    }
    if (this.isTrustedProxy(physicalIp)) {
      return this.toIpv6(xffIp.split(',')[0].trim());
    }
    this.logger.warn({ physicalIp, xffIp }, 'Untrusted proxy detected');
    return this.toIpv6(physicalIp);
  }

  /**
   * Set client IP and check if client should be rejected
   * @param client The client instance
   * @param xffIp Optional X-Forwarded-For IP
   * @returns true if client should be rejected (bad IP or too many connections)
   */
  async setClientIp(client: Client, xffIp?: string): Promise<boolean> {
    return this.withClientUpdate(client, async () => {
      const newIp = this.getRealIp(client.physicalIp(), xffIp);
      const prevIp = client.ip;
      client.ip = newIp;
      if (
        prevIp === newIp ||
        this.ctx.config.getBoolean('NO_CONNECT_COUNT_LIMIT')
      )
        return false;

      await this.releaseCountedIp(client);
      const isLocal =
        newIp.includes('127.0.0.1') ||
        newIp.includes('::1') ||
        this.isTrustedProxy(newIp);
      client.isLocal = isLocal;

      const tracked = !isLocal && !client.isInternal;
      const connectCount = await this.changeConnectedIpCount(
        newIp,
        tracked ? 1 : 0,
      );
      if (tracked) this.countedIps.set(client, newIp);
      const badCount = await this.getBadIpCount(newIp);
      if (badCount <= 5 && connectCount <= 10) return false;
      this.logger.info(
        { ip: newIp, badCount, connectCount },
        'Rejecting bad IP',
      );
      client.disconnect();
      return true;
    });
  }

  /**
   * Mark an IP as bad (increment bad count)
   * @param ip The IP address to mark as bad
   */
  async addBadIp(ip: string): Promise<void> {
    const count = await this.ctx.aragami.lock(
      `BadIpCountCache:${ip}`,
      async () => {
        const row =
          (await this.ctx.aragami.get(BadIpCountCache, ip)) ??
          Object.assign(new BadIpCountCache(), { ip });
        const count = (row.count || 0) + 1;
        if (count <= 0) {
          await this.ctx.aragami.del(BadIpCountCache, ip);
          return count;
        }
        row.count = Incr(1);
        return (
          await this.ctx.aragami.set(row, { key: ip, ttl: IP_RESOLVER_TTL })
        ).count;
      },
    );
    this.logger.warn({ ip, count }, 'Bad IP count incremented');
  }

  /**
   * Get the current connection count for an IP
   */
  async getConnectedIpCount(ip: string): Promise<number> {
    const data = await this.ctx.aragami.get(ConnectedIpCountCache, ip);
    return data?.count || 0;
  }

  /**
   * Get the bad count for an IP
   */
  async getBadIpCount(ip: string): Promise<number> {
    const data = await this.ctx.aragami.get(BadIpCountCache, ip);
    return data?.count || 0;
  }

  /**
   * Clear all connection counts (useful for testing or maintenance)
   */
  async clearConnectionCounts(): Promise<void> {
    await this.ctx.aragami.clear(ConnectedIpCountCache);
    this.logger.debug('Connection counts cleared');
  }

  /**
   * Clear all bad IP counts (useful for testing or maintenance)
   */
  async clearBadIpCounts(): Promise<void> {
    await this.ctx.aragami.clear(BadIpCountCache);
    this.logger.debug('Bad IP counts cleared');
  }

  private changeConnectedIpCount(ip: string, delta: number) {
    return this.ctx.aragami.lock(`ConnectedIpCountCache:${ip}`, async () => {
      const current = await this.ctx.aragami.get(ConnectedIpCountCache, ip);
      const count = Math.max(0, (current?.count || 0) + delta);
      if (count === 0) {
        if (current) await this.ctx.aragami.del(ConnectedIpCountCache, ip);
        return count;
      }
      const row = current ?? Object.assign(new ConnectedIpCountCache(), { ip });
      row.count = delta > 0 ? Incr(delta) : count;
      return (
        await this.ctx.aragami.set(row, { key: ip, ttl: IP_RESOLVER_TTL })
      ).count;
    });
  }

  private async withClientUpdate<T>(client: Client, update: () => Promise<T>) {
    const pending = (this.clientUpdates.get(client) ?? Promise.resolve()).then(
      update,
      update,
    );
    this.clientUpdates.set(client, pending);
    try {
      return await pending;
    } finally {
      if (this.clientUpdates.get(client) === pending)
        this.clientUpdates.delete(client);
    }
  }

  private async releaseCountedIp(client: Client) {
    const ip = this.countedIps.get(client);
    if (ip === undefined) return;
    await this.changeConnectedIpCount(ip, -1);
    this.countedIps.delete(client);
  }

  private releaseClientIp(client: Client) {
    return this.withClientUpdate(client, () => this.releaseCountedIp(client));
  }
}
