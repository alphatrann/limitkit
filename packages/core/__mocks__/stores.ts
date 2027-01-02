import {
  Algorithm,
  AlgorithmConfig,
  RateLimitRuleResult,
  Store,
  StoreRequest,
} from '../src/types';

export class MockStore implements Store {
  async consume({ ops }: StoreRequest): Promise<RateLimitRuleResult[]> {
    return ops.map(() => this.allow());
  }

  async peek(): Promise<RateLimitRuleResult> {
    return this.allow();
  }

  private allow(): RateLimitRuleResult {
    return { allowed: true, limit: 1, remaining: 1, resetAt: Date.now() };
  }
}

export class SpyStore implements Store {
  calls: StoreRequest[] = [];

  peekCalls: Array<{
    key: string;
    algorithm: AlgorithmConfig;
    now: number;
    cost: number;
  }> = [];

  constructor(private delegate: Store) {}

  async consume(request: StoreRequest) {
    this.calls.push(request);
    return this.delegate.consume(request);
  }

  async peek<TConfig extends AlgorithmConfig>(
    key: string,
    algorithm: Algorithm<TConfig>,
    now: number,
    cost: number = 1,
  ) {
    this.peekCalls.push({ key, algorithm: algorithm.config, now, cost });
    return this.delegate.peek!(key, algorithm, now, cost);
  }
}
