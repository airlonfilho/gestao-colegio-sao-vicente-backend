import { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { textoOpcional } from "../utils/zod.js";
import { anoEscolar, bloquearAnoLetivo, filtrarTurmas } from "../services/ano-letivo.js";
import { incluirResponsavel, ocultarDesconto } from "../utils/privacidade.js";
import { escopoProfessor, SEM_ACESSO } from "../utils/escopo.js";

/** Mesmas opções do select do frontend (src/schema.ts). */
export const NIVEIS_ENSINO = ["Infantil", "Fundamental I", "Fundamental II", "Ensino Médio"] as const;

export const schema = z.object({
  nome: z.string().min(1),
  nivelEnsino: z.enum(NIVEIS_ENSINO, {
    errorMap: () => ({ message: "Nível de ensino inválido. Use: " + NIVEIS_ENSINO.join(", ") }),
  }),
  sala: textoOpcional,
  anoLetivo: z.number().int().min(1900).max(9999),
  valorMensalidade: z.number().positive(),
  /** Currículo da turma. Ao enviar, substitui a lista inteira; omitir mantém a atual. */
  disciplinaIds: z.array(z.number().int()).optional(),
});

/** Achata o include `disciplinas: [{ disciplinaId }]` em `disciplinaIds: number[]`, formato usado pelo frontend. */
export function comDisciplinaIds<T extends { disciplinas: { disciplinaId: number }[] }>(turma: T) {
  const { disciplinas, ...resto } = turma;
  return { ...resto, disciplinaIds: disciplinas.map((d) => d.disciplinaId).sort((a, b) => a - b) };
}

export const includeCurriculo = { disciplinas: { select: { disciplinaId: true } } } as const;

export default async function turmasRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);

  /** Retorna os IDs sem duplicatas, ou responde 400 se algum não existir. */
  async function validarDisciplinas(ids: number[] | undefined, reply: FastifyReply) {
    if (ids === undefined) return undefined;
    const unicos = [...new Set(ids)];
    const encontradas = await app.prisma.disciplina.count({ where: { id: { in: unicos } } });
    if (encontradas !== unicos.length) {
      reply.code(400).send({ message: "Selecione disciplinas cadastradas." });
      return null;
    }
    return unicos;
  }

  // Professor recebe só as turmas em que leciona, com o currículo restrito às disciplinas dele.
  app.get("/", async (request) => {
    const filtro = filtrarTurmas(request.query as { anoLetivo?: string; escopo?: string });
    const escopo = await escopoProfessor(app, request);
    const turmas = await app.prisma.turma.findMany({
      where: { ...filtro, id: escopo ? { in: escopo.turmaIds } : undefined },
      include: { _count: { select: { alunos: true } }, ...includeCurriculo },
      orderBy: { nome: "asc" },
    });
    return turmas.map(comDisciplinaIds).map((t) =>
      escopo ? { ...t, disciplinaIds: t.disciplinaIds.filter((id) => escopo.disciplinasDaTurma(t.id).includes(id)) } : t,
    );
  });

  // Mesmo formato de GET /alunos: cada aluno com turma e responsavel.
  app.get("/:id/alunos", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    const escopo = await escopoProfessor(app, request);
    if (escopo && !escopo.turmaIds.includes(id)) return reply.code(403).send(SEM_ACESSO);
    const alunos = await app.prisma.aluno.findMany({
      where: { turmaId: id },
      include: { turma: true, responsavel: incluirResponsavel(request.user.perfil) },
      orderBy: { nome: "asc" },
    });
    return alunos.map((a) => ocultarDesconto(request.user.perfil, a));
  });

  app.post("/", { preHandler: app.authorize(["admin"]) }, async (request, reply) => {
    const body = schema.safeParse(request.body);
    if (!body.success) return reply.code(400).send(body.error.flatten());

    const { disciplinaIds, ...dados } = body.data;
    const ids = await validarDisciplinas(disciplinaIds, reply);
    if (ids === null) return;

    const turma = await app.prisma.$transaction(async tx => {
      await bloquearAnoLetivo(tx);
      const encerrada = await tx.anoLetivoEncerrado.findUnique({ where: { anoLetivo: dados.anoLetivo } });
      return tx.turma.create({
        data: { ...dados, arquivada: dados.anoLetivo < anoEscolar() || Boolean(encerrada), disciplinas: { create: (ids ?? []).map((disciplinaId) => ({ disciplinaId })) } },
        include: includeCurriculo,
      });
    });
    return reply.code(201).send(comDisciplinaIds(turma));
  });

  app.patch("/:id", { preHandler: app.authorize(["admin"]) }, async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    const body = schema.partial().safeParse(request.body);
    if (!body.success) return reply.code(400).send(body.error.flatten());

    const { disciplinaIds, ...dados } = body.data;
    const ids = await validarDisciplinas(disciplinaIds, reply);
    if (ids === null) return;

    // Ao tirar uma disciplina do currículo, os vínculos de professor dela nessa turma saem junto
    // (decisão de produto: vínculo fora do currículo não tem uso). Tudo numa transação.
    const turma = await app.prisma.$transaction(async (tx) => {
      await bloquearAnoLetivo(tx);
      const atual = await tx.turma.findUnique({ where: { id }, include: { _count: { select: { alunos: true } } } });
      if (!atual) return null;
      let arquivada = atual.arquivada;
      if (dados.anoLetivo !== undefined && dados.anoLetivo !== atual.anoLetivo) {
        if (atual._count.alunos || atual.turmaOrigemId || atual.arquivada) return false;
        const encerrada = await tx.anoLetivoEncerrado.findUnique({ where: { anoLetivo: dados.anoLetivo } });
        arquivada = dados.anoLetivo < anoEscolar() || Boolean(encerrada);
      }
      if (ids) {
        await tx.turmaDisciplinaProfessor.deleteMany({
          where: { turmaId: id, disciplinaId: { notIn: ids } },
        });
      }
      return tx.turma.update({
        where: { id },
        data: {
          ...dados, arquivada,
          ...(ids ? { disciplinas: { deleteMany: {}, create: ids.map((disciplinaId) => ({ disciplinaId })) } } : {}),
        },
        include: includeCurriculo,
      });
    });
    if (turma === null) return reply.code(404).send({ message: "Turma não encontrada." });
    if (turma === false) return reply.code(409).send({ message: "O ano letivo desta turma está vinculado ao histórico de matrículas." });
    return comDisciplinaIds(turma);
  });

  app.delete("/:id", { preHandler: app.authorize(["admin"]) }, async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    await app.prisma.turma.delete({ where: { id } });
    return reply.code(204).send();
  });
}
