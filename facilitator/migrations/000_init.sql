create table if not exists meta (
  key text primary key,
  value text not null
);

insert into meta (key, value)
values ('schema', 'aether-0')
on conflict do nothing;
