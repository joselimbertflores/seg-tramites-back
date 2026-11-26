import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, PipelineStage, Types } from 'mongoose';

import { Communication, SendStatus } from 'src/modules/communications/schemas';
import {
  GetCommunicationHistoryDto,
  GetCorrespondenceByAccountDto,
  GetTotalCommunicationsByUnit,
  PaginationReportDto,
} from '../dtos';
import { Account } from 'src/modules/administration/schemas';
import { PaginationDto } from 'src/modules/common';

export interface PendingReportAccount {
  id: string;
  fullName: string | null;
  jobTitle: string | null;
  inbox: { pending: number; received: number; subtotal: number };
  outbox: { pending: number; autoRejected: number; subtotal: number };
  total: number;
}

@Injectable()
export class ReportCommunicationsService {
  constructor(
    @InjectModel(Communication.name) private communicationModel: Model<Communication>,
    @InjectModel(Account.name) private accountModel: Model<Account>,
  ) {}

  async getTotalByUnit(params: GetTotalCommunicationsByUnit, dependencyId: string) {
    const { startDate, endDate, filterBy, group } = params;
    const unit = await this.accountModel
      .find({ dependencia: dependencyId })
      .populate({ path: 'officer', select: 'nombre paterno materno' })
      .select('officer jobtitle');

    const pipeline: PipelineStage[] = [
      {
        $match: {
          [`${filterBy}.account`]: { $in: unit.map((account) => account._id) },
          sentDate: {
            $gte: startDate,
            $lte: endDate,
          },
          ...(group && { ['procedure.group']: group }),
        },
      },
      // 2. Agrupar por cuenta (funcionario) y estado
      {
        $group: {
          _id: {
            account: `$${filterBy}.account`,
            status: '$status',
          },
          count: { $sum: 1 },
        },
      },
      // 3. Agrupar por cuenta y acumular statusCounts + total
      {
        $group: {
          _id: '$_id.account',
          statusCounts: {
            $push: {
              status: '$_id.status',
              count: '$count',
            },
          },
          total: { $sum: '$count' },
        },
      },
      {
        $sort: { total: -1 },
      },
    ];
    const result = await this.communicationModel.aggregate(pipeline);
    const mapResult = new Map(result.map(({ _id, ...props }) => [String(_id), props]));
    return unit.map((account) => ({
      id: account._id,
      fullName: account.officer?.fullName,
      jobTitle: account.jobtitle,
      ...(mapResult.get(String(account._id)) || { statusCounts: [], total: 0 }),
    }));
  }

  async getCorrespondenceStatusByUnit(params: GetCorrespondenceByAccountDto, defaultDependencyId: string) {
    const { filterBy, dependencyId } = params;

    const unit = await this.accountModel
      .find({ dependencia: dependencyId ?? defaultDependencyId })
      .populate({ path: 'officer', select: 'nombre paterno materno' })
      .select('officer jobtitle');

    const statuses =
      filterBy === 'recipient'
        ? [SendStatus.Pending, SendStatus.Received]
        : [SendStatus.Pending, SendStatus.Rejected, SendStatus.AutoRejected];

    const pipeline: PipelineStage[] = [
      {
        $match: {
          [`${filterBy}.account`]: { $in: unit.map((account) => account._id) },
          status: { $in: statuses },
        },
      },
      {
        $group: {
          _id: {
            account: `$${filterBy}.account`,
            status: '$status',
          },
          count: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: '$_id.account',
          statusCounts: {
            $push: {
              status: '$_id.status',
              count: '$count',
            },
          },
          total: { $sum: '$count' },
        },
      },
      {
        $sort: { total: -1 },
      },
    ];

    const result: { statusCounts: { status: SendStatus; count: number }[]; total: 0; _id: string }[] =
      await this.communicationModel.aggregate(pipeline);

    const mapResult = new Map(result.map(({ _id, ...props }) => [String(_id), props]));

    return unit.map((account) => {
      const itemResult = mapResult.get(String(account._id)) || {
        statusCounts: [],
        total: 0,
      };

      return {
        id: account._id,
        fullName: account.officer?.fullName,
        jobTitle: account.jobtitle,
        total: itemResult.total,
        statusCounts: statuses.map((status) => {
          return {
            status,
            count: itemResult.statusCounts.find((item) => item.status === status)?.count ?? 0,
          };
        }),
      };
    });
  }

  async getPendingByUnit(institutionId: string) {
    const accounts = await this.accountModel
      .find({ institution: institutionId })
      .select('dependencia officer jobtitle')
      .populate({ path: 'dependencia', select: 'nombre' })
      .populate({ path: 'officer', select: 'nombre paterno materno' });

    if (!accounts.length) return { generatedAt: new Date(), dependencies: [], total: 0 };

    const accountIds = accounts.map(({ _id }) => _id);
    const [inboxCounts, outboxCounts] = await Promise.all([
      this.communicationModel.aggregate<{ _id: Types.ObjectId; pending: number; received: number }>([
        {
          $match: {
            'recipient.account': { $in: accountIds },
            status: { $in: [SendStatus.Pending, SendStatus.Received] },
          },
        },
        {
          $group: {
            _id: '$recipient.account',
            pending: { $sum: { $cond: [{ $eq: ['$status', SendStatus.Pending] }, 1, 0] } },
            received: { $sum: { $cond: [{ $eq: ['$status', SendStatus.Received] }, 1, 0] } },
          },
        },
      ]),
      this.communicationModel.aggregate<{ _id: Types.ObjectId; pending: number; autoRejected: number }>([
        {
          $match: {
            'sender.account': { $in: accountIds },
            status: { $in: [SendStatus.Pending, SendStatus.AutoRejected] },
          },
        },
        {
          $group: {
            _id: '$sender.account',
            pending: { $sum: { $cond: [{ $eq: ['$status', SendStatus.Pending] }, 1, 0] } },
            autoRejected: { $sum: { $cond: [{ $eq: ['$status', SendStatus.AutoRejected] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const inboxByAccount = new Map(inboxCounts.map((counts) => [String(counts._id), counts]));
    const outboxByAccount = new Map(outboxCounts.map((counts) => [String(counts._id), counts]));
    const byDependency = new Map<
      string | null,
      { id: string | null; name: string; accounts: PendingReportAccount[]; total: number }
    >();
    let total = 0;

    for (const account of accounts) {
      const id = String(account._id);
      const { pending: inboxPending = 0, received = 0 } = inboxByAccount.get(id) ?? {};
      const { pending: outboxPending = 0, autoRejected = 0 } = outboxByAccount.get(id) ?? {};
      const inbox = { pending: inboxPending, received, subtotal: inboxPending + received };
      const outbox = { pending: outboxPending, autoRejected, subtotal: outboxPending + autoRejected };
      const accountTotal = inbox.subtotal + outbox.subtotal;

      const dependencyId = account.dependencia ? String(account.dependencia._id) : null;
      let dependency = byDependency.get(dependencyId);
      if (!dependency) {
        dependency = { id: dependencyId, name: account.dependencia?.nombre ?? 'Sin dependencia', accounts: [], total: 0 };
        byDependency.set(dependencyId, dependency);
      }

      dependency.accounts.push({
        id,
        fullName: account.officer?.fullName ?? null,
        jobTitle: account.jobtitle ?? null,
        inbox,
        outbox,
        total: accountTotal,
      });
      dependency.total += accountTotal;
      total += accountTotal;
    }

    const dependencies = [...byDependency.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    for (const dependency of dependencies) {
      dependency.accounts.sort((a, b) => b.total - a.total || (a.fullName ?? '').localeCompare(b.fullName ?? ''));
    }

    return { generatedAt: new Date(), dependencies, total };
  }

  async getCorrespondenceByAccount(accountId: string, params: GetCorrespondenceByAccountDto) {
    const { filterBy } = params;
    const statuses =
      filterBy === 'recipient'
        ? [SendStatus.Pending, SendStatus.Received]
        : [SendStatus.Pending, SendStatus.Rejected, SendStatus.AutoRejected];
    return await this.communicationModel
      .find({
        [`${filterBy}.account`]: accountId,
        status: { $in: statuses },
      })
      .lean();
  }

  async getHistory(accountId: string, paginationParams: PaginationReportDto, filterParams: GetCommunicationHistoryDto) {
    const { term, limit, offset, export: isExport } = paginationParams;
    const { startDate, endDate } = filterParams;

    const regex = term ? new RegExp(term, 'i') : undefined;

    const dateRange = this.normalizeDateRange(startDate, endDate);
    const query: FilterQuery<Communication> = {
      status: SendStatus.Completed,
      'sender.account': accountId,
      ...(regex && {
        $or: [{ 'procedure.code': regex }, { 'procedure.reference': regex }],
      }),
      ...(dateRange && { sentDate: dateRange }),
    };
    if (isExport) {
      const communications = await this.communicationModel
        .find(query)
        .populate({ path: 'procedure.ref', select: 'state' })
        .sort({ sentDate: 1 })
        .lean();

      return { communications, length: communications.length };
    }

    const [communications, length] = await Promise.all([
      this.communicationModel
        .find(query)
        .populate({ path: 'procedure.ref', select: 'state' })
        .limit(limit)
        .skip(offset)
        .lean(),
      this.communicationModel.countDocuments(query),
    ]);

    return { communications, length };
  }

  normalizeDateRange(start?: Date, end?: Date) {
    const range: any = {};

    if (start) {
      const startDate = new Date(start);
      startDate.setHours(0, 0, 0, 0);
      range.$gte = startDate;
    }

    if (end) {
      const endDate = new Date(end);
      endDate.setHours(23, 59, 59, 999);
      range.$lte = endDate;
    }

    return Object.keys(range).length ? range : undefined;
  }

  async getUnlinkData(account: Account) {
    const inboxFilter = {
      'recipient.account': account._id,
      status: { $in: [SendStatus.Pending, SendStatus.Received] },
    };

    const outboxFilter = {
      'sender.account': account._id,
      status: { $in: [SendStatus.Pending, SendStatus.AutoRejected] },
    };
    const [inboxItems, outboxItems] = await Promise.all([
      this.communicationModel.find(inboxFilter).sort({ createdAt: 1 }).lean(),

      this.communicationModel.find(outboxFilter).sort({ createdAt: 1 }).lean(),
    ]);

    const inboxSummary = inboxItems.reduce(
      (acc, item) => {
        if (item.status === SendStatus.Pending) acc.pending++;
        if (item.status === SendStatus.Received) acc.received++;
        return acc;
      },
      { pending: 0, received: 0 },
    );
    const outboxSummary = outboxItems.reduce(
      (acc, item) => {
        if (item.status === SendStatus.Pending) acc.pending++;
        if (item.status === SendStatus.AutoRejected) acc.autoRejected++;
        return acc;
      },
      { pending: 0, autoRejected: 0 },
    );
    return {
      officer: {
        fullname: account.officer.fullName,
        jobtitle: account.jobtitle,
        dependency: account.dependencia.nombre,
        institution: account.institution.nombre,
      },
      summary: {
        inbox: inboxSummary,
        outbox: outboxSummary,
      },
      inboxItems,
      outboxItems,
    };
  }

  async getAccountTrayStatus(accountId: string) {
    const inboxStatuses = [SendStatus.Pending, SendStatus.Received];
    const outboxStatuses = [SendStatus.Pending, SendStatus.Rejected, SendStatus.AutoRejected];
    const [inboxResult, outboxResult] = await Promise.all([
      this.communicationModel.aggregate([
        {
          $match: {
            'recipient.account': new Types.ObjectId(accountId),
            status: { $in: inboxStatuses },
          },
        },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
          },
        },
      ]),
      this.communicationModel.aggregate([
        {
          $match: {
            'sender.account': new Types.ObjectId(accountId),
            status: { $in: outboxStatuses },
          },
        },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
          },
        },
      ]),
    ]);
    const formatResult = (data: { _id: SendStatus; count: number }[], statuses: SendStatus[]) => {
      const breakdown = {};
      let total = 0;

      for (const status of statuses) {
        const count = data.find((item) => item._id === status)?.count ?? 0;
        breakdown[status] = count;
        total += count;
      }

      return { total, breakdown };
    };
    return {
      inbox: formatResult(inboxResult, inboxStatuses),
      outbox: formatResult(outboxResult, outboxStatuses),
    };
  }
}
