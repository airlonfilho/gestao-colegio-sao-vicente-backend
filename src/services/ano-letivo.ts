import { Prisma } from "@prisma/client";
import { hojeSP } from "../utils/relogio.js";

export const anoEscolar = (hoje = hojeSP()) => Number(hoje.slice(0, 4));

export const turmasAtuais = () => ({ arquivada: false, anoLetivo: { gte: anoEscolar() } });
export const turmasHistoricas = (): Prisma.TurmaWhereInput => ({
  OR: [{ arquivada: true }, { anoLetivo: { lt: anoEscolar() } }],
});

export const turmaHistorica = (turma: { arquivada: boolean; anoLetivo: number }) =>
  turma.arquivada || turma.anoLetivo < anoEscolar();

export function filtrarTurmas(query: { anoLetivo?: string; escopo?: string }): Prisma.TurmaWhereInput {
  const anoLetivo = /^\d{4}$/.test(query.anoLetivo ?? "") ? Number(query.anoLetivo) : undefined;
  const escopo = query.escopo === "atual" ? turmasAtuais() : query.escopo === "historico" ? turmasHistoricas() : {};
  return { AND: [escopo, { anoLetivo }] };
}

export function cobrancasHistoricas(): Prisma.MensalidadeWhereInput {
  return {
    OR: [
      { mesReferencia: { lt: `${anoEscolar()}-01` } },
      { aluno: { turma: turmasHistoricas() } },
    ],
  };
}

/** Serializa alterações do ano letivo com a geração automática de cobranças. */
export async function bloquearAnoLetivo(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${4_242_001})`;
}
