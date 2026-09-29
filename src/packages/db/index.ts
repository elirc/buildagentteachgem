import { PrismaClient } from '@prisma/client';

const prismaClientSingleton = () => {
  return new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL ?? "file:./dev.db" } } });
};

declare global {
  var prismaGlobal: undefined | ReturnType<typeof prismaClientSingleton>;
}

const db = globalThis.prismaGlobal ?? prismaClientSingleton();

export { db };

if (process.env.NODE_ENV !== 'production') {
  globalThis.prismaGlobal = db;
}
