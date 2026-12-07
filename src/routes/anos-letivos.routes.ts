import { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { anoEscolar, bloquearAnoLetivo, cobrancasHistoricas, turmaHistorica } from "../services/ano-letivo.js";
import { cobrancasDoCadastro } from "../services/cobranca.js";
import { dataCalendario } from "../utils/relogio.js";
import { includeCurriculo, schema } from "./turmas.routes.js";

const idSchema = z.coerce.number().int().positive();
const anoSchema = z.number().int().min(1900).max(9999);
export const encerramentoSchema = z.object({ anoLetivo: anoSchema });
const novaTurmaSchema = schema.omit({ disciplinaIds: true });
export const rematriculaSchema = z.object({
  alunoIds: z.array(z.number().int().positive()).max(500),
  matriculaEm: z.string().date(),
}).and(z.union([z.object({ turmaId: z.number().int().positive() }), novaTurmaSchema]))
  .refine(({ alunoIds }) => new Set(alunoIds).size === alunoIds.length, "Selecione cada aluno uma vez.");

export default async function anosLetivosRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authorize(["admin"]));

  app.get("/", async () => {
    const [turmas, cobrancas, encerrados] = await Promise.all([
      app.prisma.turma.findMany({ select: { anoLetivo: true, arquivada: true }, distinct: ["anoLetivo", "arquivada"] }),
      app.prisma.mensalidade.findMany({ where: cobrancasHistoricas(), select: { mesReferencia: true }, distinct: ["mesReferencia"] }),
      app.prisma.anoLetivoEncerrado.findMany(),
    ]);
    const anos = new Set(turmas.filter(turmaHistorica).map(t => t.anoLetivo));
    for (const { anoLetivo } of encerrados) anos.add(anoLetivo);
    for (const c of cobrancas) anos.add(Number(c.mesReferencia.slice(0, 4)));
    return { anos: [...anos].sort((a, b) => b - a) };
  });

  app.post("/encerrar", async (request, reply) => {
    const body = encerramentoSchema.safeParse(request.body);
    if (!body.success || body.data.anoLetivo !== anoEscolar()) {
      return reply.code(400).send({ message: "Selecione o ano letivo atual para encerrar." });
    }
    return app.prisma.$transaction(async tx => {
      await bloquearAnoLetivo(tx);
      const { anoLetivo } = body.data;
      await tx.anoLetivoEncerrado.upsert({ where: { anoLetivo }, create: { anoLetivo }, update: {} });
      return tx.turma.updateMany({ where: { anoLetivo, arquivada: false }, data: { arquivada: true } });
    });
  });

  app.get("/turmas/:id/rematricula", async (request, reply) => {
    const id = idSchema.safeParse((request.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ message: "Turma inválida." });
    const turma = await app.prisma.turma.findUnique({
      where: { id: id.data },
      include: { alunos: { select: { id: true, nome: true, status: true, alunoOrigemId: true }, orderBy: { nome: "asc" } } },
    });
    if (!turma || !turmaHistorica(turma)) return reply.code(404).send({ message: "Turma histórica não encontrada." });
    const origens = [...new Set(turma.alunos.map(a => a.alunoOrigemId ?? a.id))];
    const registros = await app.prisma.aluno.findMany({
      where: { OR: [{ id: { in: origens } }, { alunoOrigemId: { in: origens } }] },
      select: {
        id: true, alunoOrigemId: true,
        mensalidades: {
          where: { tipo: "MENSALIDADE", status: { in: ["PENDENTE", "ATRASADO"] }, AND: [cobrancasHistoricas()] },
          select: { valor: true },
        },
      },
    });
    const saldos = new Map<number, { total: Prisma.Decimal; quantidade: number }>();
    for (const r of registros) {
      const origem = r.alunoOrigemId ?? r.id;
      const saldo = saldos.get(origem) ?? { total: new Prisma.Decimal(0), quantidade: 0 };
      saldo.quantidade += r.mensalidades.length;
      for (const m of r.mensalidades) saldo.total = saldo.total.add(m.valor);
      saldos.set(origem, saldo);
    }
    return turma.alunos.map(a => ({ ...a, saldo: saldos.get(a.alunoOrigemId ?? a.id) }));
  });

  app.post("/turmas/:id/rematricula", async (request, reply) => {
    const id = idSchema.safeParse((request.params as { id: string }).id);
    const body = rematriculaSchema.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ message: "Confira a turma, os alunos e a data de matrícula." });
    const { alunoIds, matriculaEm, ...destino } = body.data;
    const resultado = await app.prisma.$transaction(async tx => {
      await bloquearAnoLetivo(tx);
      const origem = await tx.turma.findUnique({ where: { id: id.data }, include: { ...includeCurriculo, alunos: { where: { id: { in: alunoIds } } } } });
      if (!origem || !turmaHistorica(origem)) return { status: 404, message: "Turma histórica não encontrada." };
      if (origem.alunos.length !== alunoIds.length) return { status: 400, message: "Selecione os alunos da turma de origem." };
      const existente = "turmaId" in destino ? await tx.turma.findUnique({ where: { id: destino.turmaId } }) : null;
      if ("turmaId" in destino && (!existente || !alunoIds.length)) return { status: 400, message: "Selecione uma turma e pelo menos um aluno." };
      const ano = "turmaId" in destino ? existente!.anoLetivo : destino.anoLetivo;
      if (ano <= origem.anoLetivo || ano < anoEscolar() || existente?.arquivada || Number(matriculaEm.slice(0, 4)) > ano) {
        return { status: 400, message: "Use uma turma aberta de um ano posterior e informe a data da nova matrícula." };
      }
      if (!existente) {
        const arquivada = await tx.anoLetivoEncerrado.findUnique({ where: { anoLetivo: ano } });
        if (arquivada) return { status: 409, message: "O ano de destino está encerrado." };
        const duplicada = await tx.turma.findUnique({ where: { turmaOrigemId_anoLetivo: { turmaOrigemId: origem.id, anoLetivo: ano } } });
        if (duplicada) return { status: 409, message: "A turma já foi duplicada para esse ano. Selecione-a como turma existente." };
      }
      const idsOrigem = origem.alunos.map(a => a.alunoOrigemId ?? a.id);
      const matriculados = await tx.aluno.findMany({
        where: { turma: { anoLetivo: ano }, OR: [{ id: { in: idsOrigem } }, { alunoOrigemId: { in: idsOrigem } }] },
        select: { nome: true },
      });
      if (matriculados.length) return { status: 409, message: "Já existe matrícula no ano de destino para " + matriculados.map(a => a.nome).join(", ") + "." };

      const turma = existente ?? await tx.turma.create({
        data: {
          ...novaTurmaSchema.parse(destino),
          turmaOrigemId: origem.id,
          disciplinas: { create: origem.disciplinas.map(({ disciplinaId }) => ({ disciplinaId })) },
        },
      });
      const alunos = [];
      for (const a of origem.alunos) {
        const aluno = await tx.aluno.create({ data: {
          nome: a.nome, dataNascimento: a.dataNascimento, foto: a.foto, responsavelId: a.responsavelId,
          turmaId: turma.id, alunoOrigemId: a.alunoOrigemId ?? a.id, matriculaEm: dataCalendario(matriculaEm),
        } });
        await cobrancasDoCadastro(tx, { ...aluno, turma });
        alunos.push(aluno.id);
      }
      return { status: 201, turmaId: turma.id, alunos };
    }, { timeout: 60_000 });
    const { status, ...dados } = resultado;
    return reply.code(status).send(dados);
  });
}
