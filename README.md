# loci

MCP server (fastmcp, stdio) for [mem-core](../tantu) — the local-first AI memory
system. Thin transport wrapper only: every tool body is argument handling plus a
call into the `mem_core` functional API (`mem_core.wiring`, `LocalSearch`,
`Storer`, `RelationalStore`). No business logic lives here.

Named for the *method of loci* — a mnemonic walk through familiar places to find
what you stored.
