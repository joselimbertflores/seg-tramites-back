import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { Model } from 'mongoose';
import { OAuthTransaction } from '../schemas/oauth-transaction.schema';

const OAUTH_TRANSACTION_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class OAuthTransactionService {
  constructor(@InjectModel(OAuthTransaction.name) private readonly transactions: Model<OAuthTransaction>) {}

  async create() {
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(64).toString('base64url');
    const transaction = await this.transactions.create({
      _id: randomBytes(32).toString('base64url'),
      stateHash: this.hash(state).toString('hex'),
      nonce,
      codeVerifier,
      expiresAt: new Date(Date.now() + OAUTH_TRANSACTION_TTL_MS),
    });
    return {
      transactionId: transaction._id,
      expiresAt: transaction.expiresAt,
      state,
      nonce,
      codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    };
  }

 async consume(
  id: string,
  state: string
): Promise<OAuthTransaction | null> {
  const transaction = await this.transactions.findOneAndDelete(
    { _id: id },
    { includeResultMetadata: false }
  );

  if (!transaction || transaction.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  const storedHash = Uint8Array.from(
    Buffer.from(transaction.stateHash, 'hex')
  );

  const receivedHash = Uint8Array.from(this.hash(state));

  if (storedHash.length !== receivedHash.length) {
    return null;
  }

  return timingSafeEqual(storedHash, receivedHash)
    ? transaction
    : null;
}

  async discard(id?: string): Promise<void> {
    if (id) await this.transactions.deleteOne({ _id: id });
  }

  private hash(value: string): Buffer {
    return createHash('sha256').update(value).digest();
  }
}
