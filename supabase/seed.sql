-- Synthetic shop setup only. This file does not create Auth users or production employees.
insert into public.locations (id, name, is_default)
values ('10000000-0000-4000-8000-000000000001', 'Shop', true);

insert into public.app_settings (id)
values (1);

insert into public.app_compatibility (
  id, schema_version, min_kiosk_version, max_kiosk_version, min_payload_version, max_payload_version
) values (1, 1, '0.0.0', '9.9.9', 1, 2);

insert into public.sync_command_counter (id, next_cursor)
values (1, 1);

insert into public.categories (name)
values ('Pantry'), ('Drinks');
