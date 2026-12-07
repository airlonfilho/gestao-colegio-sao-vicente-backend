import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { fixarAgora } from "../src/utils/relogio.js";
import { limparBanco } from "./helpers/db.js";
import { criarDisciplina, criarResponsavel, criarUsuario, logar } from "./helpers/fixtures.js";

const prisma = new PrismaClient();
const app = buildApp();
let admin: string;
let responsavelId: number;
let usuarioId: number;

function req(method: "GET" | "POST" | "PATCH", url: string, payload?: object) {
  return app.inject({ method, url, payload, headers: { authorization: `Bearer ${admin}` } });
}

beforeEach(async () => {
  fixarAgora(new Date("2026-12-07T13:00:00Z"));
  await limparBanco(prisma);
  usuarioId = (await criarUsuario(prisma, { email: "admin@teste.com", perfil: "admin" })).id;
  admin = await logar(app, "admin@teste.com");
  responsavelId = (await criarResponsavel(prisma, "Arquivo")).id;
});
afterEach(() => fixarAgora(null));
afterAll(async () => { await app.close(); await prisma.$disconnect(); });

async function cadastrar(anoLetivo: number) {
  const disciplina = await criarDisciplina(prisma, "Matemática " + anoLetivo);
  const turma = await req("POST", "/turmas", {
    nome: "8º Ano A", nivelEnsino: "Fundamental II", anoLetivo, valorMensalidade: 500, disciplinaIds: [disciplina.id],
  });
  expect(turma.statusCode, turma.body).toBe(201);
  const turmaId = turma.json().id as number;
  const aluno = await req("POST", "/alunos", {
    nome: "Ana", turmaId, responsavelId, matriculaEm: anoLetivo + "-02-01",
  });
  expect(aluno.statusCode, aluno.body).toBe(201);
  return { turmaId, alunoId: aluno.json().id as number, disciplinaId: disciplina.id };
}

it("registra pagamentos antigos e impede cobrança automática e lembretes do histórico", async () => {
  const { alunoId } = await cadastrar(2020);
  expect(await prisma.mensalidade.count({ where: { alunoId } })).toBe(0);
  const dados = { alunoId, anoLetivo: 2020, valor: 400, vencimento: "2020-03-10" };
  const aberta = await req("POST", "/mensalidades/historico", { ...dados, mesReferencia: "2020-03" });
  expect(aberta.statusCode, aberta.body).toBe(201);
  const paga = await req("POST", "/mensalidades/historico", {
    ...dados, mesReferencia: "2020-04", vencimento: "2020-04-10", formaPagamento: "PIX", dataPagamento: "2020-04-05",
  });
  expect(paga.statusCode, paga.body).toBe(201);
  expect((await req("POST", "/mensalidades/historico", { ...dados, mesReferencia: "2020-03" })).statusCode).toBe(409);
  const lista = (await req("GET", "/mensalidades?escopo=historico&anoLetivo=2020")).json();
  expect(lista.map((m: { status: string }) => m.status)).toEqual(["ATRASADO", "PAGO"]);
  expect((await req("GET", "/mensalidades?escopo=atual")).json()).toEqual([]);
  expect((await req("POST", "/mensagens-whatsapp/lembrete", { mensalidadeId: lista[0].id })).statusCode).toBe(409);
  expect((await req("POST", "/mensalidades/gerar", { mesReferencia: "2020-07" })).statusCode).toBe(400);
});

it("encerra a turma e preserva o boletim e as pendências ao duplicar matrículas", async () => {
  const { turmaId, alunoId, disciplinaId } = await cadastrar(2026);
  await prisma.nota.create({ data: { alunoId, disciplinaId, bimestre: 1, anoLetivo: 2026, nota: 8, lancadoPor: usuarioId } });
  expect((await req("POST", "/anos-letivos/encerrar", { anoLetivo: 2026 })).statusCode).toBe(200);
  expect((await req("GET", "/alunos?escopo=atual")).json()).toEqual([]);
  const rota = `/anos-letivos/turmas/${turmaId}/rematricula`;
  const previa = (await req("GET", rota)).json();
  expect(previa[0].saldo.quantidade).toBe(1);
  const dados = { alunoIds: [alunoId], matriculaEm: "2027-02-01", nome: "9º Ano A", anoLetivo: 2027, nivelEnsino: "Fundamental II", valorMensalidade: 550 };
  const duplicada = await req("POST", rota, dados);
  expect(duplicada.statusCode, duplicada.body).toBe(201);
  expect((await req("POST", rota, dados)).statusCode).toBe(409);
  const nova = duplicada.json();
  const boletimOriginal = (await req("GET", `/alunos/${alunoId}/boletim`)).json();
  const novoBoletim = (await req("GET", `/alunos/${nova.alunos[0]}/boletim`)).json();
  expect(boletimOriginal.aluno.turma.nome).toBe("8º Ano A");
  expect(boletimOriginal.notas).toHaveLength(1);
  expect(novoBoletim.aluno.turma.disciplinaIds).toEqual([disciplinaId]);
  expect(novoBoletim.notas).toEqual([]);
  expect(await prisma.mensalidade.count({ where: { alunoId: nova.alunos[0] } })).toBe(0);
  expect((await req("PATCH", `/alunos/${alunoId}`, { turmaId: nova.turmaId })).statusCode).toBe(409);
});

it("filtra boletins pelo ano da matrícula histórica ou de um registro acadêmico", async () => {
  const antigo = await cadastrar(2020);
  const atual = await cadastrar(2026);
  const outro = await cadastrar(2021);
  await prisma.nota.create({
    data: { alunoId: atual.alunoId, disciplinaId: atual.disciplinaId, bimestre: 1, anoLetivo: 2020, nota: 7, lancadoPor: usuarioId },
  });
  const lista = await req("GET", "/alunos?status=TODOS&anoBoletim=2020");
  expect(lista.statusCode, lista.body).toBe(200);
  const ids = lista.json().map((a: { id: number }) => a.id);
  expect(ids).toHaveLength(2);
  expect(ids).toContain(antigo.alunoId);
  expect(ids).toContain(atual.alunoId);
  expect(ids).not.toContain(outro.alunoId);
});
