insert into schema_compatibility (id, version) values (1, 13)
on conflict(id) do update set version = 13 where schema_compatibility.version < 13;
