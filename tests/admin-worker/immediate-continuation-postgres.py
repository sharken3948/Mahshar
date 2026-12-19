"""One-hour deadline and immediate continuation checks on disposable PostgreSQL."""
before_rows = sql("SELECT md5(coalesce(string_agg(to_jsonb(r)::text,'' ORDER BY r.id),'')) FROM worker_runs r;")
before_control = sql("SELECT md5(to_jsonb(c)::text) FROM worker_control c WHERE id=1;")
before_acquisition = sql("SELECT md5(to_jsonb(c)::text) FROM admin_acquisition_control c WHERE id=1;")
before_create = sql("SELECT pg_get_functiondef('public.mahshar_worker_create_target_run(boolean)'::regprocedure);")
try:
    sql('BEGIN;\n' + IMMEDIATE_CONTINUATION.read_text() + '\nCOMMIT;')
except subprocess.CalledProcessError as error:
    raise AssertionError(error.stderr) from error
assert sql("SELECT md5(coalesce(string_agg(to_jsonb(r)::text,'' ORDER BY r.id),'')) FROM worker_runs r;") == before_rows
assert sql("SELECT md5(to_jsonb(c)::text) FROM worker_control c WHERE id=1;") == before_control
assert sql("SELECT md5(to_jsonb(c)::text) FROM admin_acquisition_control c WHERE id=1;") == before_acquisition
assert sql("SELECT pg_get_functiondef('public.mahshar_worker_create_target_run(boolean)'::regprocedure);") == before_create.replace("interval '15 minutes'", "interval '60 minutes'")
for role in ['anon', 'authenticated']:
    for signature in ['mahshar_worker_create_target_run(boolean)', 'mahshar_acquisition_create_next_run(uuid,uuid)']:
        assert sql(f"SELECT has_function_privilege('{role}','public.{signature}','EXECUTE');") == 'f'

sql("""UPDATE worker_runs SET status='stopped',created_at=date_trunc('day',clock_timestamp(),'UTC')-interval '1 day'
 WHERE status IN ('queued','running','stop_requested');
 UPDATE worker_runs SET created_at=date_trunc('day',clock_timestamp(),'UTC')-interval '1 day';
 UPDATE worker_control SET desired_state='stopped';
 UPDATE admin_acquisition_control SET desired_state='stopped',continuation_run_id=NULL;""")
fresh = rpc_json('mahshar_worker_create_target_run(false)')
duration = float(sql(f"SELECT EXTRACT(EPOCH FROM deadline_at-created_at) FROM worker_runs WHERE id='{fresh['id']}';"))
assert 3590 < duration < 3610, duration
assert fresh['qualified_target'] == 50 and fresh['raw_candidate_limit'] == 300
sql(f"""UPDATE worker_runs SET status='stopped',processed_count=1,source_cursor=1,
 checkpoint='{{"version":1,"nextIndex":1,"batchSize":300}}'::jsonb WHERE id='{fresh['id']}';
 UPDATE worker_control SET desired_state='stopped',current_checkpoint=(SELECT checkpoint FROM worker_runs WHERE id='{fresh['id']}'),
 checkpoint_run_id='{fresh['id']}';""")
resumed = rpc_json('mahshar_worker_create_target_run(true)')
assert resumed['deadline_at'] == fresh['deadline_at'] and resumed['discovery_batch_id'] == fresh['discovery_batch_id']
sql(f"UPDATE worker_runs SET status='stopped' WHERE id='{resumed['id']}'; UPDATE worker_control SET desired_state='stopped';")

def immediate_parent(*, source_exhausted=False, progress=True):
    created = rpc_json('mahshar_worker_create_target_run(false)')
    sql(f"""UPDATE worker_runs SET status='completed',processed_count={300 if progress else 0},
      source_cursor={300 if progress else 0},source_exhausted={'true' if source_exhausted else 'false'},
      checkpoint='{{"version":1,"nextIndex":{300 if progress else 0},"batchSize":300}}'::jsonb,
      completion_reason='{'source_exhausted' if source_exhausted else 'hard_limit_reached'}',completed_at=clock_timestamp()
      WHERE id='{created['id']}'; UPDATE worker_control SET desired_state='stopped';""")
    return created

def start_epoch():
    sql("UPDATE admin_acquisition_control SET desired_state='running',epoch=gen_random_uuid(),operating_mode='continuous',continuation_run_id=NULL;")
    return sql('SELECT epoch FROM admin_acquisition_control WHERE id=1;')

parent = immediate_parent()
epoch = start_epoch()
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    children = list(pool.map(lambda _: rpc_json(f"mahshar_acquisition_create_next_run('{epoch}','{parent['id']}')"), range(2)))
assert children[0]['id'] == children[1]['id']
assert int(sql(f"SELECT count(*) FROM worker_runs WHERE acquisition_parent_run_id='{parent['id']}';")) == 1
child = children[0]
latency = float(sql(f"SELECT EXTRACT(EPOCH FROM c.created_at-p.completed_at) FROM worker_runs c,worker_runs p WHERE c.id='{child['id']}' AND p.id='{parent['id']}';"))
assert 0 <= latency < 10, latency
assert 3590 < float(sql(f"SELECT EXTRACT(EPOCH FROM deadline_at-created_at) FROM worker_runs WHERE id='{child['id']}';")) < 3610
rpc_json(f"mahshar_worker_claim_run('{child['id']}')")
sql('SET ROLE service_role; SELECT mahshar_acquisition_set_state(false); SELECT mahshar_worker_request_stop();')
assert sql(f"SET ROLE service_role; SELECT (mahshar_acquisition_create_next_run('{epoch}','{child['id']}')).id;") == ''
assert sql("SELECT desired_state FROM admin_acquisition_control WHERE id=1;") == 'stopped'
sql(f"UPDATE worker_runs SET status='stopped' WHERE id='{child['id']}'; UPDATE worker_control SET desired_state='stopped';")

# Remove earlier fixtures' due work, then prove a durable mail recovery clock
# still permits continuation after directory exhaustion.
sql("""UPDATE worker_control SET mail_reconcile_cursor=NULL;
 UPDATE worker_candidates SET status='filtered' WHERE status='deferred';
 UPDATE worker_leads SET status='rejected',mail_refresh_due_at=NULL;
 UPDATE worker_providers SET status='rejected',mail_intake_due_at=NULL;""")
due_provider = sql("""INSERT INTO worker_providers(canonical_name,canonical_domain,status,mail_intake_due_at)
 VALUES('Due recovery fixture','immediate-due.example','active',clock_timestamp()-interval '1 minute') RETURNING id;""")
due_parent = immediate_parent(source_exhausted=True)
epoch = start_epoch()
due_child = rpc_json(f"mahshar_acquisition_create_next_run('{epoch}','{due_parent['id']}')")
assert due_child['acquisition_parent_run_id'] == due_parent['id']
sql(f"""UPDATE worker_runs SET status='stopped' WHERE id='{due_child['id']}';
 UPDATE worker_control SET desired_state='stopped';
 UPDATE admin_acquisition_control SET desired_state='stopped';
 UPDATE worker_providers SET mail_intake_due_at=NULL WHERE id='{due_provider}';""")

exhausted = immediate_parent(source_exhausted=True)
epoch = start_epoch()
assert sql(f"SET ROLE service_role; SELECT (mahshar_acquisition_create_next_run('{epoch}','{exhausted['id']}')).id;") == ''
assert sql("SELECT desired_state FROM admin_acquisition_control WHERE id=1;") == 'stopped'

empty = immediate_parent(progress=False)
epoch = start_epoch()
assert sql(f"SET ROLE service_role; SELECT (mahshar_acquisition_create_next_run('{epoch}','{empty['id']}')).id;") == ''
assert sql("SELECT desired_state FROM admin_acquisition_control WHERE id=1;") == 'stopped'

between = immediate_parent()
epoch = start_epoch()
sql('SET ROLE service_role; SELECT mahshar_acquisition_set_state(false);')
assert sql(f"SET ROLE service_role; SELECT (mahshar_acquisition_create_next_run('{epoch}','{between['id']}')).id;") == ''

sql("UPDATE worker_runs SET created_at=date_trunc('day',clock_timestamp(),'UTC')-interval '1 day';")
limited = immediate_parent()
sql("""WITH ids AS (SELECT gen_random_uuid() id FROM generate_series(1,19))
 INSERT INTO worker_runs(id,discovery_batch_id,deadline_at,status,batch_size,processed_count,checkpoint,completion_reason)
 SELECT id,id,clock_timestamp()+interval '1 hour','completed',300,300,
 '{"version":1,"nextIndex":300,"batchSize":300}'::jsonb,'hard_limit_reached' FROM ids;""")
assert int(sql("SELECT count(*) FROM worker_runs WHERE created_at>=date_trunc('day',clock_timestamp(),'UTC');")) == 20
epoch = start_epoch()
assert sql(f"SET ROLE service_role; SELECT (mahshar_acquisition_create_next_run('{epoch}','{limited['id']}')).id;") == ''
assert sql("SELECT desired_state FROM admin_acquisition_control WHERE id=1;") == 'stopped'
print('PASS: additive one-hour deadline, historical records and resume, immediate atomic replay, Stop, source exhaustion, empty run, daily cap and ACLs', flush=True)
