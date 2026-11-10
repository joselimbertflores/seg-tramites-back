import { BadRequestException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, ClientSession, Document } from 'mongoose';
import * as bcrypt from 'bcrypt';

import { PaginationDto } from 'src/modules/common/dtos/pagination.dto';
import { generatePassword } from 'src/helpers';
import { CreateUserDto, UpdateUserDto } from '../dtos';
import { User } from '../schemas';
import { RoleService } from './role.service';
import { AuthSessionService } from '../../auth/services/auth-session.service';

export interface IdentityShadowUser {
  externalKey: string;
  fullName: string;
}

@Injectable()
export class UserService {
  constructor(
    @InjectModel(User.name) private userModel: Model<User>,
    private roleService: RoleService,
    private sessions: AuthSessionService,
  ) {}

  async findAll({ limit, offset, term }: PaginationDto) {
    const query: FilterQuery<User> = {
      ...(term && { fullname: new RegExp(term, 'i') }),
    };
    const [users, length] = await Promise.all([
      this.userModel.find(query).populate('roles').skip(offset).limit(limit).sort({ _id: -1 }),
      this.userModel.count(query),
    ]);
    return { users: users.map((user) => this.plainUser(user)), length };
  }

  async create(userDto: CreateUserDto, session?: ClientSession) {
    if (userDto.roles) await this.roleService.requireRoles(userDto.roles, session);
    const password = generatePassword();
    const encryptPassword = await this.encryptPassword(password);

    const createdUser = new this.userModel({
      ...userDto,
      password: encryptPassword,
    });

    try {
      await createdUser.save(session ? { session } : {});
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
        throw new BadRequestException(`El login ${userDto.login} ya existe`);
      }
      throw new InternalServerErrorException('Error create user');
    }
    return {
      user: this.plainUser(createdUser),
      generatedPassword: password,
    };
  }

  async update(id: string, userDto: UpdateUserDto) {
    const userDb = await this.userModel.findById(id);
    if (!userDb) throw new NotFoundException(`User ${id} not found`);

    if (userDto.roles) await this.roleService.requireRoles(userDto.roles);

    try {
      const updatedUser = await this.userModel.findByIdAndUpdate(id, userDto, { new: true }).populate('roles');
      if (userDto.isActive === false) await this.sessions.deleteLocalByUser(id);
      return this.plainUser(updatedUser);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
        throw new BadRequestException(`Login ${userDto.login} already exists`);
      }
      throw new InternalServerErrorException('Error update user');
    }
  }

  async searchUser(term: string) {
    return await this.userModel
      .find({ fullname: new RegExp(term, 'i'), isActive: true })
      .limit(7)
      .select({ fullname: 1 });
  }

  async resetPassword(user: User) {
    const localUser = await this.userModel.findById(user._id).select('login password');
    if (!localUser?.login || !localUser.password) {
      throw new BadRequestException('El usuario no tiene credenciales locales para restablecer');
    }
    const newPassword = generatePassword();
    const encryptPassword = await this.encryptPassword(newPassword);
    await this.userModel.updateOne({ _id: user._id }, { password: encryptPassword, updatedPassword: false });
    return { password: newPassword };
  }

  async findOrCreateIdentityShadow(identity: IdentityShadowUser, session: ClientSession): Promise<User> {
    const user = await this.userModel.findOneAndUpdate(
      { externalKey: identity.externalKey },
      {
        $set: { fullname: identity.fullName },
        $setOnInsert: {
          externalKey: identity.externalKey,
          roles: [],
          isActive: true,
        },
      },
      {
        new: true,
        upsert: true,
        runValidators: true,
        setDefaultsOnInsert: true,
        session,
      },
    );

    return user;
  }

  private encryptPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 10);
  }

  private plainUser(user: User): User {
    const result = user instanceof Document ? user.toObject() : user;
    delete result.password;
    return result;
  }
}
