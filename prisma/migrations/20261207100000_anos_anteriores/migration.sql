ALTER TABLE "turmas" ADD COLUMN "arquivada" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "turma_origem_id" INTEGER;
ALTER TABLE "alunos" ADD COLUMN "aluno_origem_id" INTEGER;

CREATE TABLE "anos_letivos_encerrados" (
    "ano_letivo" INTEGER NOT NULL,
    CONSTRAINT "anos_letivos_encerrados_pkey" PRIMARY KEY ("ano_letivo")
);

CREATE UNIQUE INDEX "turmas_turma_origem_id_ano_letivo_key" ON "turmas"("turma_origem_id", "ano_letivo");
CREATE INDEX "turmas_ano_letivo_arquivada_idx" ON "turmas"("ano_letivo", "arquivada");
CREATE INDEX "alunos_aluno_origem_id_idx" ON "alunos"("aluno_origem_id");

ALTER TABLE "turmas" ADD CONSTRAINT "turmas_turma_origem_id_fkey"
    FOREIGN KEY ("turma_origem_id") REFERENCES "turmas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "alunos" ADD CONSTRAINT "alunos_aluno_origem_id_fkey"
    FOREIGN KEY ("aluno_origem_id") REFERENCES "alunos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
