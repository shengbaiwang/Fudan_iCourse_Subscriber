/* Synthetic integration test. Set PLAYWRIGHT_MODULE and SQLJS_DIR to installed dependencies.
   Example: SQLJS_DIR=/tmp/icourse-console-test-assets node tests/browser_console.cjs
   Set SEA_TEST_RUN_ONLY=1 to exercise the run page on both transports.
   No request reaches GitHub and all workflow dispatches are intercepted. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const {execFileSync} = require('node:child_process');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const sqlDir = process.env.SQLJS_DIR;
if (!sqlDir) throw new Error('Set SQLJS_DIR to a directory containing sql-wasm.js and sql-wasm.wasm (sql.js 1.12.0)');

(async () => {
  execFileSync('python3', ['scripts/build_frontend.py'], {cwd: root});
  const SQL = await require(path.join(sqlDir, 'sql-wasm.js'))({locateFile: name => path.join(sqlDir, name)});
  const schemaContext = {window: {}};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'local_web/static/browser/schema.js'), 'utf8'), schemaContext);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'local_web/static/organization.js'), 'utf8'), schemaContext);
  const organization = schemaContext.window.ICS.organization;
  const database = new SQL.Database();
  database.exec(schemaContext.window.ICS.schema.SCHEMA_SQL);
  database.run("INSERT INTO courses VALUES ('1', '现代思想史', '陈老师'), ('2', '科学与社会', '李老师')");
  database.run("INSERT INTO all_courses(course_id,term,title,teacher,dept) VALUES ('1','2026-秋','现代思想史','陈老师','014 历史学系'), ('2','2026-秋','科学与社会','李老师','历史学系')");
  const catalogInsert = database.prepare('INSERT INTO all_courses(course_id,term,title,teacher,dept) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 207; i++) catalogInsert.run([
    `catalog-${String(i).padStart(3,'0')}`, i < 205 ? '2026-秋' : '2026-春', '目录课程', '目录教师', '目录学院',
  ]);
  catalogInsert.run(['field-id','2026-秋','另一课程','独特教师','独特学院']);
  catalogInsert.free();
  database.run("INSERT INTO meta VALUES ('subscribed_course_ids','1')");
  const checkProgress = {run_id:'43',round:2,completed:47,failed:53,waiting:50,remaining:522,
    updated_at:'2026-12-16T14:07:29Z',pending:[['private','private']]};
  database.run("INSERT INTO meta VALUES ('subscription_check_round',?)", [JSON.stringify(checkProgress)]);
  database.run("INSERT INTO lectures(sub_id,course_id,sub_title,summary,transcript,processed_at,summary_model) VALUES ('10','1','2026-03-09第11-12节', '# 导论\n\n**理论**与实践。<script>window.pwned=1</script>','专属转录关键词','2026-09-08','test/model-a'), ('11','1','2026-03-09第6-8节','第二篇笔记','第二份转录','2026-09-07','test/model-b')");
  database.run("INSERT INTO lectures(sub_id,course_id,sub_title,error_stage) VALUES ('12','1','2026-03-10第1-2节','no_video')");
  database.run("UPDATE lectures SET error_msg='no playable video URL', error_count=78, retry_after=2000000000 WHERE sub_id='12'");
  database.run("INSERT INTO lectures(sub_id,course_id,sub_title,error_stage,error_msg,retry_after) VALUES ('13','1','2026-05-01第1-2节','video_access','当前账号未选该课程，平台不允许观看录播',2000000000)");
  database.run("UPDATE lectures SET transcript_source='official', recording_duration=3600, recording_duration_source='sub-info.video_duration_seconds', ppt_warning='课件清单读取失败（TimeoutError）' WHERE sub_id='10'");
  const searchInsert = database.prepare("INSERT INTO lectures(sub_id,course_id,sub_title,summary) VALUES (?, '2', ?, ?)");
  for (let i = 0; i < 45; i++) searchInsert.run([`search-${String(i).padStart(3,'0')}`, `分页笔记 ${i}`, `分页关键词 ${i}`]);
  searchInsert.free();
  database.run("INSERT INTO summary_versions VALUES ('10','test/model-a','# 导论\n\n理论与实践','2026-09-08'), ('10','test/model-b','# 另一个版本\n\n观点比较','2026-09-07'), ('10','test/model-a','# 历史版本\n\n第一次输出','2026-09-06')");
  database.run("INSERT INTO ppt_pages(sub_id,page_num,created_sec,text,ocr_status) VALUES ('10',1,62,'专属 OCR 关键词','done')");
  const bytes = Buffer.from(database.export());
  const password = crypto.createHash('sha256').update('ICSv2:student:password').digest('hex');
  const encrypt = input => {
    const salt = Buffer.from('testSalt');
    const key = crypto.pbkdf2Sync(password, salt, 100000, 48, 'sha256');
    const cipher = crypto.createCipheriv('aes-256-cbc', key.subarray(0, 32), key.subarray(32));
    return Buffer.concat([Buffer.from('Salted__'), salt, cipher.update(input), cipher.final()]);
  };
  const blobs = {index: encrypt(Buffer.from(JSON.stringify({shards: [{name:'test.db.gz.enc'}]}))), shard: encrypt(zlib.gzipSync(bytes)), legacy: encrypt(zlib.gzipSync(bytes))};
  const provider = {name:'test',base_url:'https://example.test/v1',api_key_env:'LLM_TEST_API_KEY',models:['model-a','model-b'],enabled:true,api_key_configured:true};
  const rows = (sql, params = []) => {
    const statement = database.prepare(sql);
    try {
      statement.bind(params);
      const result = [];
      while (statement.step()) result.push(statement.getAsObject());
      return result;
    } finally { statement.free(); }
  };
  const courses = rows("SELECT c.*,ac.term,ac.dept,COUNT(l.sub_id) total_count,SUM(l.summary IS NOT NULL) summary_count,MAX(l.processed_at) last_updated FROM courses c LEFT JOIN lectures l USING(course_id) LEFT JOIN all_courses ac USING(course_id) GROUP BY c.course_id");
  const lectures = rows("SELECT *,summary IS NOT NULL has_summary,transcript IS NOT NULL transcript_available FROM lectures WHERE course_id='1'");
  const lecture = {...rows("SELECT l.*,c.title course_title,c.teacher FROM lectures l JOIN courses c USING(course_id) WHERE sub_id='10'")[0],summary_versions:rows("SELECT * FROM summary_versions"),ppt_pages:rows("SELECT * FROM ppt_pages")};
  let sections = [{id:'study', name:'学习区'}];
  let sectionsRevision = 0;
  let zones = {}, names = {}, version = 'commit-1', missingShard = false, legacy = false, liveShard = false;
  let holidayIds = [];
  let localRevision = 0, localJobs = [], runRequests = [], preferences = {course_ids:['1'],lecture_order:'api'};
  let dispatches = [], workflowReadFails = false, latestCloudRun = null;
  const approvalRequests = [];
  const blockedRun = {id:42,name:'iCourse Check',status:'completed',conclusion:'action_required',
    event:'schedule',created_at:new Date().toISOString(),html_url:'https://github.com/alice/fork/actions/runs/42'};
  let autoCheckPauses = {};
  let localDeleteRejected = false;
  const deletedLocalCourses = new Set(), deletedLocalLectures = new Set();
  const server = http.createServer((req,res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const relative = pathname.replace(/^\/(fork|local)\//, '') || 'index.html';
    const base = pathname.startsWith('/fork/') ? 'dist/frontend' : 'local_web/static';
    const file = path.join(root, base, relative.endsWith('/') ? relative + 'index.html' : relative);
    if (!file.startsWith(path.join(root,base)) || !fs.existsSync(file)) {res.writeHead(404);res.end();return;}
    const ext=path.extname(file);
    res.setHeader('Content-Type', {'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json'}[ext] || 'application/octet-stream');
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser, lastPage;
  try {
    browser = await chromium.launch({headless:true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
    const context = await browser.newContext({viewport: {width:1280,height:900}, colorScheme: 'dark'});
    await context.route('**/*', async route => {
      const request=route.request(), url=new URL(request.url());
      const json = data => route.fulfill({json:data});
      if (/\/workflow-approvals$|\/approve$/.test(url.pathname)) {
        approvalRequests.push(url.pathname);
        return route.fulfill({status:500,json:{detail:'Automatic workflow approval must not be requested'}});
      }
      if (url.hostname==='cdnjs.cloudflare.com') {
        const name = path.basename(url.pathname);
        if (['sql-wasm.js','sql-wasm.wasm'].includes(name)) return route.fulfill({path:path.join(sqlDir,name), contentType:name.endsWith('.wasm')?'application/wasm':'text/javascript'});
      }
      if (url.hostname==='api.github.com') {
        const p=url.pathname.replace('/repos/alice/fork','');
        if (!p) return json({full_name:'alice/fork'});
        if (p.startsWith('/git/ref/')) return json({object:{sha:version}});
        if (p.startsWith('/git/commits/')) return json({tree:{sha:'tree'}});
        if (p.startsWith('/git/trees/')) return json({tree:legacy ? [{type:'blob',path:'data/icourse.db.gz.enc',sha:'legacy'}] : [
          {type:'blob',path:'data/icourse-index.enc',sha:liveShard?'indexLive':'index'},
          ...(!missingShard ? [{type:'blob',path:'data/shards/test.db.gz.enc',sha:liveShard?'shardLive':'shard'}] : []),
        ]});
        if (p.startsWith('/git/blobs/')) return route.fulfill({body:blobs[p.split('/').at(-1)],contentType:'application/octet-stream'});
        if (p==='/actions/workflows/check.yml/runs') return json({workflow_runs:[blockedRun, latestCloudRun].filter(Boolean)});
        if (p==='/actions/runs') return workflowReadFails
          ? route.fulfill({status:503,json:{message:'Synthetic refresh failure'}})
          : json({workflow_runs:[blockedRun, latestCloudRun].filter(Boolean)});
        if (p==='/actions/variables/MODEL_PROVIDERS_JSON') return json({value:JSON.stringify({version:1,providers:[provider]})});
        if (p==='/actions/variables/LECTURE_ORDER') return json({value:'api'});
        if (p==='/actions/variables/COURSE_AUTO_CHECK_JSON') {
          if (request.method()==='PATCH') autoCheckPauses=JSON.parse(request.postDataJSON().value);
          return json({value:JSON.stringify(autoCheckPauses)});
        }
        if (p==='/actions/secrets') return json({secrets:[{name:'LLM_TEST_API_KEY'}]});
        if (p.endsWith('/dispatches')) {dispatches.push({path:p,body:request.postDataJSON()});return route.fulfill({status:204});}
        throw new Error(`Unexpected GitHub request: ${request.method()} ${p}`);
      }
      if (url.origin===origin && url.pathname.startsWith('/api/local/')) {
        const p=url.pathname.slice('/api/local'.length);
        if (p==='/status') return json({configured:true,keychain_available:false,database_ready:true,repository:{owner:'alice',repo:'fork',branch:'data'},database:{courses:2,lectures:3,ready:2,failed:0,commit_sha:'fixture',revision:localRevision,latest_note_at:'2026-09-08',subscription_check:checkProgress},update:{state:'current'}});
        if (p==='/sync') return json({unchanged:true});
        if (p==='/run-capabilities') return json({local:true,github:true,process_ready:true,summary_ready:true});
        if (p==='/run-preferences') {if(request.method()==='PUT') preferences=request.postDataJSON();return json(preferences);}
        if (p==='/runs') {
          if (request.method()==='POST') {
            const payload=request.postDataJSON();runRequests.push(payload);
            if (payload.kind==='subscription') {
              if (latestCloudRun) return json({ok:true,target:'github',existing_run_id:latestCloudRun.id});
              dispatches.push({path:'/actions/workflows/check.yml/dispatches',body:{inputs:{}}});
              return json({ok:true,target:'github'});
            }
            if(payload.target==='github') dispatches.push({path:p,body:{inputs:{course_ids:payload.course_ids.join(','),lecture_order:payload.lecture_order}}});
            else localJobs=[{id:'local-job',kind:payload.kind,status:'in_progress',total:2,completed:1,failed:0,current:'合成处理中',logs:['合成日志']}];
            return json({ok:true,target:payload.target,job:localJobs[0]});
          }
          return json({jobs:localJobs});
        }
        if(p==='/runs/local-job/cancel') {localJobs[0].status='cancelled';return json(localJobs[0]);}
        if (p==='/courses') return json(courses.filter(course => !deletedLocalCourses.has(course.course_id)).map(course => ({...course,
          total_count:course.total_count - rows('SELECT sub_id FROM lectures WHERE course_id=?',[course.course_id]).filter(row=>deletedLocalLectures.has(row.sub_id)).length})));
        if (p.startsWith('/notebook')) return json([]);
        if (p==='/note-library') return json({notes:[],folders:[]});
        if (p==='/lecture-names') {if(request.method()==='PUT') {const body=request.postDataJSON();names[body.sub_id]=body.name;} return json({names});}
        if (p==='/lecture-holidays') {
          if(request.method()==='PUT') {
            const body=request.postDataJSON();
            holidayIds=holidayIds.filter(id=>id!==body.sub_id);
            if(body.holiday) holidayIds.push(body.sub_id);
          }
          return json({sub_ids:holidayIds});
        }
        if (p==='/course-zones') {if(request.method()==='PUT') {const body=request.postDataJSON();zones[body.course_id]=organization.updateMemberships(zones[body.course_id],body.zones??[body.zone],body.operation||'replace',new Set(['archive','unassigned',...sections.map(s=>s.id)]));} return json({zones,sections,revision:sectionsRevision,default_zone:"unassigned"});}
        if (p==='/course-sections' && request.method()==='PUT') {
          const body = request.postDataJSON();
          if (body.revision !== sectionsRevision) return route.fulfill({status:400,json:{detail:'分区已在其他窗口更新'}});
          sections = organization.validateSections(body.sections);
          const allowed = new Set(['archive','unassigned',...sections.map(s=>s.id)]);
          zones = Object.fromEntries(Object.entries(zones).map(([id,zone])=>[id,organization.normalizeMemberships(zone,allowed)]));
          sectionsRevision++;
          return json({zones,sections,revision:sectionsRevision,default_zone:'unassigned'});
        }
        if (p==='/workflows') return workflowReadFails
          ? route.fulfill({status:503,json:{detail:'Synthetic refresh failure'}})
          : json([blockedRun, latestCloudRun].filter(Boolean));
        if (p==='/courses/1/lectures') return json(lectures.filter(row=>!deletedLocalLectures.has(row.sub_id)));
        if (p==='/courses/2/lectures') return json(rows("SELECT * FROM lectures WHERE course_id='2'"));
        if (p==='/lectures/10') return json(lecture);
        if (p==='/model-providers') return json({source:'github-variable',providers:[provider]});
        if (p==='/search') {
          const q = url.searchParams.get('q'), domains = url.searchParams.get('domains').split(',');
          const page = Number(url.searchParams.get('page') || 1), size = Number(url.searchParams.get('page_size') || 20);
          let results = [];
          if (q==='关键词' && domains.includes('ocr')) results=[{sub_id:'10',course_id:'1',course_title:'现代思想史',sub_title:lecture.sub_title,hit_field:'ocr',snippet:'专属 OCR 关键词'}];
          if (q==='分页关键词' && domains.includes('summary') && url.searchParams.get('course_id')!=='1') {
            results=rows("SELECT sub_id,course_id,sub_title,summary snippet,'summary' hit_field FROM lectures WHERE course_id='2' ORDER BY sub_id DESC");
          }
          return json({total:results.length,page,has_more:page*size<results.length,results:results.slice((page-1)*size,page*size)});
        }
        if (p==='/subscriptions/auto-check') {
          const payload=request.postDataJSON();
          if (payload.paused) autoCheckPauses[payload.course_id]='synthetic-pause';
          else delete autoCheckPauses[payload.course_id];
          return json({course_ids:['1'],paused_course_ids:Object.keys(autoCheckPauses),courses:[{...courses[0],pause_scan_pending:true,pending_count:1}]});
        }
        if (p==='/subscriptions') return json({course_ids:['1'],paused_course_ids:Object.keys(autoCheckPauses),courses:[{...courses[0],pause_scan_pending:true,pending_count:1}]});
        if (p==='/subscription-catalog') {
          const q = `%${(url.searchParams.get('q') || '').trim()}%`, term = url.searchParams.get('term') || '';
          const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
          const size = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 20, 200));
          const where = '(title LIKE ? OR teacher LIKE ? OR dept LIKE ? OR course_id LIKE ?)' + (term ? ' AND term = ?' : '');
          const params = [q,q,q,q,...(term ? [term] : [])];
          const total = rows(`SELECT COUNT(*) n FROM all_courses WHERE ${where}`,params)[0].n;
          return json({terms:['2026-秋','2026-春'],total,page,page_size:size,has_more:page*size<total,
            courses:rows(`SELECT course_id,term,title,teacher,dept FROM all_courses WHERE ${where} ORDER BY term DESC,title COLLATE NOCASE,course_id LIMIT ? OFFSET ?`,[...params,size,(page-1)*size])});
        }
        if (p.endsWith('/dispatch')) {
          const body = request.postDataJSON();
          if (p==='/workflows/delete_course.yml/dispatch') {
            if (localDeleteRejected) return route.fulfill({status:502,json:{detail:'合成删除提交失败'}});
            const courseIds = body.inputs.course_ids.split(','), subIds = body.inputs.sub_ids.split(',').filter(Boolean);
            courseIds.forEach(cid => {
              if (!subIds.length) deletedLocalCourses.add(cid);
              rows('SELECT sub_id FROM lectures WHERE course_id=?',[cid]).forEach(row => {
                if (!subIds.length || subIds.includes(row.sub_id)) deletedLocalLectures.add(row.sub_id);
              });
            });
            localRevision++;
          }
          dispatches.push({path:p,body});
          return json({ok:true,local_deleted:p==='/workflows/delete_course.yml/dispatch'});
        }
        throw new Error(`Unexpected local request: ${p}`);
      }
      if (url.origin===origin) return route.continue();
      // Keep the test deterministic/offline, including progressive rich Markdown.
      return route.abort();
    });
    async function verifyRunPage(page, mode, history, blockedTask) {
      await page.locator('#view-run:not(.hidden)').waitFor();
      const picker = page.locator('#rerun-course-list');
      const custom = page.locator('#run-custom');
      assert.equal(await custom.isVisible(),true);
      assert.equal(await picker.locator('[data-course-id="catalog-206"]').count(),1);
      const beforeUpdate = dispatches.length;
      await page.evaluate(() => {
        window.originalRunApi = api;
        api = async (path, options) => {
          if (path === '/api/local/subscriptions' && runSubmitting === 'update') {
            await new Promise(resolve => { window.releaseRunUpdate = resolve; });
            return {course_ids:['1','2','3','4'],paused_course_ids:['2'],
              courses:[{course_id:'3',auto_check_stopped:true}]};
          }
          if (path === '/api/local/run-preferences' && runSubmitting === 'update') {
            return {course_ids:['4','3','2','1'],lecture_order:'oldest'};
          }
          return window.originalRunApi(path, options);
        };
      });
      workflowReadFails = true;
      await page.locator('#run-button').click();
      await page.waitForFunction(() => Boolean(window.releaseRunUpdate));
      assert.equal(await page.locator('#run-button').isDisabled(),true);
      assert.equal(await page.locator('#rerun-page-submit').isDisabled(),true);
      await page.evaluate(() => {
        $('#run-button').click();
        window.releaseRunUpdate();
      });
      await history.getByText('已提交',{exact:true}).waitFor();
      await page.locator('#run-history-feedback').getByRole('button',{name:'重试'}).waitFor();
      assert.equal(dispatches.length, beforeUpdate + 1);
      assert.equal(dispatches.at(-1).path,'/actions/workflows/check.yml/dispatches');
      assert.deepEqual(dispatches.at(-1).body.inputs,{});
      if (mode==='local') assert.deepEqual(runRequests.at(-1),{target:'github',kind:'subscription'});
      assert.equal(await page.evaluate(()=>rerunSelectedCourseIds.has('catalog-206')),true);
      assert.equal(await blockedTask.locator('details').evaluate(node=>node.open),true);
      await page.evaluate(() => { api = window.originalRunApi; });
      latestCloudRun = {id:43,name:'iCourse Check',status:'in_progress',event:'workflow_dispatch',
        created_at:new Date().toISOString(),html_url:'https://github.com/alice/fork/actions/runs/43'};
      workflowReadFails = false;
      await page.locator('#refresh-runs-button').click();
      await history.locator('[data-task-key="cloud:43"]').waitFor();
      assert.equal(await history.getByText('已提交',{exact:true}).count(),0);
      assert.equal(await history.locator('article').first().getAttribute('data-task-key'),'cloud:43');
      assert.equal(await page.locator('#run-update-feedback').innerText(),'');
      assert.match(await page.locator('#run-library-status').innerText(),/最新课程笔记/);
      assert.match(await history.innerText(),/第 2 轮.*生成 47 篇.*50 节等材料.*3 节待重试.*剩余 522 节/);
      await page.locator('#run-button').click();
      await page.locator('#run-update-feedback').getByText('没有重复提交',{exact:false}).waitFor();
      assert.equal(dispatches.length,beforeUpdate+1);
      assert.equal(await history.getByText('已提交',{exact:true}).count(),0);
      latestCloudRun = null;

      const beforeRejected = dispatches.length;
      for (const [failure, expected] of [
        ['empty', '没有可更新的订阅课程'],
        ['model', '请先在模型与 API 中启用模型'],
        ['request', '合成提交失败'],
      ]) {
        await page.evaluate(failure => {
          api = async (path, options) => {
            if (path === '/api/local/subscriptions' && runSubmitting === 'update' && failure === 'empty') {
              return {course_ids:[],paused_course_ids:[],courses:[]};
            }
            if (path === '/api/local/runs' && options?.method === 'POST') {
              throw new Error(failure === 'model' ? '请先在模型与 API 中启用模型' : '合成提交失败');
            }
            return window.originalRunApi(path, options);
          };
        },failure);
        await page.locator('#run-button').click();
        await page.locator('#run-update-feedback').getByText(expected,{exact:false}).waitFor();
        assert.equal(dispatches.length, beforeRejected);
        if (failure === 'model') {
          assert.equal(await page.locator('#run-update-feedback').getByRole('button',{name:'模型与 API'}).isVisible(),true);
        }
      }
      await page.evaluate(() => { api = window.originalRunApi; });

      await page.locator('#run-clear-selection').click();
      await page.locator('#run-undo').getByRole('button',{name:'撤销'}).click();
      assert.equal(await page.evaluate(()=>rerunSelectedCourseIds.has('catalog-206')),true);
      await page.locator('#run-clear-selection').click();
      await page.locator('#run-filter-all').click();
      await page.locator('#run-kind').selectOption('rerun');
      await picker.getByRole('button',{name:'选择现代思想史的课次'}).click();
      const lectureChoice = picker.locator('[data-run-focus="lecture:10"]');
      await lectureChoice.check();
      await page.evaluate(() => { rerunLectureCache.get('1').find(row=>String(row.sub_id)==='10').auto_title = '更新后的标题'; renderRerunView(); });
      assert.equal(await lectureChoice.evaluate(node => node === document.activeElement && node.checked),true);
      await page.locator('#run-kind').selectOption('process');
      assert.equal(await page.evaluate(()=>rerunSelectedSubIds.size),0);
      await page.locator('#run-undo').getByRole('button',{name:'撤销'}).click();
      assert.equal(await lectureChoice.isChecked(),true);
      await page.locator('#run-kind').selectOption('process');
      await picker.locator('[data-course-id="1"] .run-course-check input').check();
      await picker.locator('[data-course-id="2"] .run-course-check input').check();
      await page.locator('#run-filter-selected').click();
      const orderedCourses = () => picker.locator('.run-course').evaluateAll(nodes=>nodes.map(node=>node.dataset.courseId));
      assert.deepEqual(await orderedCourses(),['1','2']);
      await picker.locator('[data-course-id="2"] .run-drag-grip').dragTo(picker.locator('[data-course-id="1"]'));
      assert.deepEqual(await orderedCourses(),['2','1']);
      await page.locator('#run-undo').getByRole('button',{name:'撤销'}).click();
      assert.deepEqual(await orderedCourses(),['1','2']);
      await page.getByRole('button',{name:'上移科学与社会',exact:true}).click();
      assert.deepEqual(await orderedCourses(),['2','1']);
      await page.locator('#run-options summary').click();
      await page.locator('#run-lecture-order').selectOption('newest');
      assert.match(await page.locator('#run-model-order').innerText(),/test \/ model-a/);
      const customDispatchCount = dispatches.length;
      await page.locator('#rerun-page-submit').click();
      await history.getByText('已提交',{exact:true}).waitFor();
      assert.equal(dispatches.length,customDispatchCount + 1);
      assert.equal(dispatches.at(-1).body.inputs.course_ids,'2,1');
      assert.equal(dispatches.at(-1).body.inputs.lecture_order,'newest');
      assert.equal(dispatches.at(-1).body.inputs.summary_provider,undefined);
      assert.equal(dispatches.at(-1).body.inputs.summary_model,undefined);

      await page.locator('#run-target').selectOption('local');
      await page.locator('#run-custom-toggle').click();
      if(mode==='local') {
        for (const failure of ['dependencies','busy']) {
          await page.evaluate(failure => {
            api = async (path,options) => {
              if (path === '/api/local/run-capabilities' && failure === 'dependencies') {
                return {process_ready:false,summary_ready:false,missing:['ASR']};
              }
              if (path === '/api/local/runs' && options?.method === 'POST') {
                throw new Error('已有本地任务运行');
              }
              return window.originalRunApi(path, options);
            };
          },failure);
          await page.locator('#rerun-page-submit').click();
          const feedback = page.locator('#run-draft-feedback');
          await feedback.getByRole('button',{name:failure === 'busy' ? '查看任务' : '改用 GitHub Actions'}).waitFor();
        }
        await page.evaluate(() => { api = window.originalRunApi; });
        await page.locator('#run-api-key').fill('synthetic-local-key');
        await page.locator('#rerun-page-submit').click();
        await page.getByText('合成处理中',{exact:false}).waitFor();
        assert.equal(runRequests.at(-1).target,'local');
        assert.equal(runRequests.at(-1).api_key,'synthetic-local-key');
        assert.equal(await page.locator('#run-api-key').inputValue(),'');
        const localTask = history.locator('[data-task-key="local:local-job"]');
        await localTask.locator('summary').click();
        await localTask.locator('summary').focus();
        await page.evaluate(() => refreshRunHistory(['local']));
        assert.equal(await localTask.locator('summary').evaluate(node=>node.parentElement.open && node===document.activeElement),true);
        await page.getByRole('button',{name:'停止本地任务'}).click();
        await localTask.getByText('已停止',{exact:true}).waitFor();
        await page.locator('#run-custom-toggle').click();
        await page.locator('#run-save-priority').click();
        await page.waitForFunction(()=>document.querySelector('#run-priority-status').textContent==='已保存');
        assert.equal(preferences.lecture_order,'newest');
      } else {
        assert.equal(await page.locator('#rerun-page-submit').isDisabled(),true);
        assert.equal(await page.locator('#run-button').isDisabled(),true);
        assert.equal(await page.locator('#run-local-link').isVisible(),true);
      }
      assert.equal(await page.evaluate(()=>localStorage.getItem(runTargetKey())), 'local');
      await page.evaluate(async () => {
        resetRunView();
        await loadRunView();
      });
      assert.equal(await page.locator('#run-target').inputValue(), 'local');
      assert.equal(await custom.isVisible(),false);
      await page.locator('.desktop-nav [data-view="settings"]').click();
      await page.locator('#settings-rerun-button').click();
      assert.equal(await custom.isVisible(),true);
      assert.equal(await page.locator('#run-kind').inputValue(),'rerun');
      await page.locator('#run-options summary').click();
      await page.locator('#single-run-ids').fill('very-long-' + 'course-'.repeat(10));
      await page.locator('#single-run-ids').press('Enter');
      assert.equal(await picker.locator('.run-course').count(),1);
      await page.evaluate(()=>window.scrollTo(0,0));
      await page.screenshot({path:`/tmp/icourse-${mode}-run-desktop.png`,fullPage:true});
      await page.setViewportSize({width:390,height:844});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-run-mobile.png`,fullPage:true});
      await page.locator('#theme-toggle').click();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-run-mobile-light.png`,fullPage:true});
      await page.locator('#theme-toggle').click();
      await page.setViewportSize({width:1280,height:900});
    }
    for (const mode of ['local','fork']) {
      const page=await context.newPage();
      lastPage=page;
      const errors=[];
      page.on('pageerror', error => errors.push(error.message));
      page.on('dialog', dialog=>dialog.accept());
      await page.addInitScript(() => localStorage.setItem('icourse-local-course-filter', JSON.stringify({kind:'dept',value:'014 历史学系'})));
      await page.goto(`${origin}/${mode}/`);
      if(mode==='fork') {
        await page.locator('#setup:not(.hidden)').waitFor();
        for(const [name,value] of Object.entries({owner:'alice',repo:'fork',token:'synthetic-token',stuid:'student',uispsw:'password'})) await page.locator(`[name="${name}"]`).fill(value);
        await page.locator('#setup-form button[type="submit"]').click();
      }
      await page.locator('.course-card').first().waitFor();
      if (process.env.SEA_TEST_RUN_ONLY === '1') {
        await page.locator('.desktop-nav [data-view="subscriptions"]').click();
        await page.locator('#subscription-query').fill('catalog-206');
        await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 1 门课程 · 第 1–1 条');
        await page.locator('#subscription-catalog .subscription-row').last().getByRole('button',{name:'单次运行',exact:true}).click();
        const history = page.locator('#run-history-list');
        const blockedTask = history.locator('[data-task-key="cloud:42"]');
        await blockedTask.locator('summary').click();
        await verifyRunPage(page, mode, history, blockedTask);
        assert.deepEqual(errors, []);
        await page.close();
        console.log(`${mode}: run page passed`);
        continue;
      }
      assert.equal(await page.locator('.course-card').count(),2);
      const dept = page.locator('#course-sidebar [data-filter-kind="dept"][data-filter-value="历史学系"]');
      assert.equal(await dept.count(), 1);
      assert.equal(await dept.locator('.sidebar-count').textContent(), '2');
      assert.equal(await dept.getAttribute('aria-current'), 'page');
      assert.equal(await page.locator('#course-sidebar [data-filter-value="014 历史学系"]').count(), 0);
      assert.match(await page.locator('#course-filter-caption').textContent(), /历史学系 · 2 门/);
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('icourse-local-course-filter')).value), '历史学系');
      if (mode === 'fork') {
        assert.equal(await page.evaluate(() => window.ICS.db.getAllCoursesDepts().filter(name => name.includes('历史学系')).join(',')), '历史学系');
        assert.equal(await page.evaluate(() => window.ICS.db.countAllCourses({depts:['014 历史学系']})), 2);
        assert.equal(await page.evaluate(() => window.ICS.db.queryAll("SELECT COUNT(*) n FROM all_courses WHERE dept = '014 历史学系'")[0].n), 0);
      }
      await page.locator('#course-sidebar [data-filter-kind="all"]').click();
      await page.waitForFunction(()=>document.querySelector('#course-filter-caption').textContent.startsWith('全部课程'));
      // Compact rows retain course identity in both transports, and actions stay
      // out of the reading path until the menu is opened.
      const compactCourse = page.locator('.course-card[data-course-id="1"]');
      assert.match(await compactCourse.locator('.course-meta').innerText(), /陈老师.*历史学系.*2026 秋/s);
      const updated = compactCourse.locator('.course-updated');
      assert.match(await updated.textContent(), /更新$/);
      assert.match(await updated.getAttribute('title'), /2026-09-08/);
      assert.equal(await updated.isVisible(), true, `${mode}: recent update must remain visible under the Sea theme`);
      const titleBounds = await compactCourse.locator('.course-title-row').boundingBox();
      const updatedBounds = await updated.boundingBox();
      const asideBounds = await compactCourse.locator('.course-aside').boundingBox();
      assert.ok(titleBounds.x + titleBounds.width <= updatedBounds.x);
      assert.ok(updatedBounds.x + updatedBounds.width <= asideBounds.x);
      await page.evaluate(() => document.documentElement.dataset.theme = 'light');
      assert.equal(await updated.isVisible(), true);
      await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
      assert.equal(await compactCourse.locator('.course-archive-button,.count-badge').count(),0);
      assert.equal(await compactCourse.locator('.course-note-count.is-incomplete').count(),1);
      assert.equal(await page.locator('.course-card[data-course-id="2"] .course-note-count.is-incomplete').count(),0);
      assert.ok((await compactCourse.boundingBox()).height <= 76);
      await compactCourse.locator('.course-more-button').click();
      assert.equal(await page.locator('#view-courses').isVisible(),true);
      await page.locator('.course-context-menu').getByRole('menuitem',{name:'导出…',exact:true}).click();
      await page.locator('#data-actions-dialog').waitFor();
      assert.equal(await page.locator('#data-export-button').isVisible(),true);
      assert.equal(await page.locator('#data-delete-button').isVisible(),false);
      await page.locator('#data-actions-dialog .dialog-close').click();
      await compactCourse.click({button:'right'});
      await page.locator('.course-context-menu').getByRole('menuitem',{name:'删除…',exact:true}).click();
      await page.locator('#data-actions-dialog').waitFor();
      assert.equal(await page.locator('#data-delete-button').isVisible(),true);
      assert.equal(await page.locator('#data-export-button').isVisible(),false);
      assert.equal(await page.locator('#data-export-type').isVisible(),false);
      await page.locator('#data-actions-dialog .dialog-close').click();
      await compactCourse.locator('.course-more-button').focus();
      await page.keyboard.press('Shift+F10');
      await page.locator('.course-context-menu').waitFor();
      await page.keyboard.press('End');
      assert.equal(await page.locator('.course-context-menu button.danger').evaluate(node=>node===document.activeElement),true);
      // A background refresh must not destroy a menu under the keyboard.
      await page.evaluate(()=>renderCourses());
      assert.equal(await page.locator('.course-context-menu').count(),1);
      await page.keyboard.press('Escape');
      assert.equal(await compactCourse.locator('.course-more-button').evaluate(node=>node===document.activeElement),true);
      await compactCourse.locator('.course-more-button').click();
      await page.locator('.course-context-menu').getByRole('menuitem',{name:'归档',exact:true}).click();
      await page.waitForFunction(()=>courseZone('1')==='archive'&&!courseZoneRequests.size);
      assert.equal(await page.locator('.course-card').count(),1);
      await page.locator('#course-sidebar [data-filter-value="archive"]').click();
      await compactCourse.locator('.course-more-button').click();
      await page.locator('.course-context-menu').getByRole('menuitem',{name:'移出归档',exact:true}).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('#message .section-undo').click();
      await page.waitForFunction(()=>courseZone('1')!=='archive'&&!courseZoneRequests.size);
      await page.locator('#course-sidebar [data-filter-kind="all"]').click();
      await page.evaluate(()=>{
        window.compactOriginalCourses=courseRows;
        courseRows=courseRows.map((course,index)=>index?course:{...course,teacher:'一位姓名很长的教师及联合授课教师',dept:'包含较长完整名称的历史与文化研究学院'});
        renderCourses({keepSidebar:true});
      });
      await page.setViewportSize({width:320,height:844});
      const longMetadata = compactCourse.locator('.course-meta');
      assert.match(await longMetadata.innerText(),/一位姓名很长的教师及联合授课教师.*包含较长完整名称的历史与文化研究学院/s);
      assert.equal(await longMetadata.evaluate(node=>node.scrollWidth<=node.clientWidth&&node.scrollHeight<=node.clientHeight),true);
      assert.equal(await updated.isVisible(), true, `${mode}: recent update must remain visible on mobile`);
      const mobileUpdatedBounds = await updated.boundingBox();
      const mobileTitleBounds = await compactCourse.locator('.course-title-row').boundingBox();
      assert.ok(mobileUpdatedBounds.y >= mobileTitleBounds.y + mobileTitleBounds.height);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-compact-mobile.png`,fullPage:true});
      await page.setViewportSize({width:1280,height:900});
      await page.evaluate(()=>{courseRows=window.compactOriginalCourses;delete window.compactOriginalCourses;renderCourses();});
      await page.screenshot({path:`/tmp/icourse-${mode}-compact-desktop.png`,fullPage:true});
      // Raw API labels, saved filters and future years share one display format.
      await page.evaluate(async () => {
        window.termTestApi = window.ICOURSE_API;
        window.termTestFilter = localStorage.getItem(COURSE_FILTER_KEY);
        const rawTerms = ['2030-20311','2025-2026暑期','2025-20262','2025-20261','2024-20252','2024-20251','2023-2024-2','2025-2026-1'];
        const rows = rawTerms.map((term, i) => ({course_id:`term-test-${i}`,title:'学期格式测试',teacher:'教师',term,dept:'院系',total_count:0,summary_count:0}));
        window.ICOURSE_API = async (url, options) => {
          if (url === '/api/local/courses') return rows;
          if (url.startsWith('/api/local/subscription-catalog')) {
            const term = new URL(url, location.href).searchParams.get('term');
            const courses = rows.filter(row => !term || window.ICS.normalizeTerm(row.term) === term);
            return {terms:rawTerms.map(window.ICS.normalizeTerm),courses,total:courses.length,page:1};
          }
          return window.termTestApi(url, options);
        };
        localStorage.setItem(COURSE_FILTER_KEY, JSON.stringify({kind:'term',value:'2025-20261'}));
        courseFilter = loadCourseFilter();
        await loadCourses();
      });
      const termItem = page.locator('#course-sidebar [data-filter-kind="term"][data-filter-value="2025–2026 秋季"]');
      assert.equal(await termItem.count(), 1);
      assert.equal(await termItem.locator('.sidebar-count').textContent(), '2');
      assert.equal(await termItem.getAttribute('aria-current'), 'page');
      assert.equal(await page.locator('.course-card').count(), 2);
      assert.match(await page.locator('.course-meta').first().innerText(), /2025 秋/);
      assert.equal(await page.evaluate(() => courseFilterCaption()), '2025 秋');
      assert.deepEqual(await page.locator('#course-sidebar [data-filter-kind="term"] .sidebar-label').allTextContents(), [
        '2030 秋','2026 暑','2026 春','2025 秋',
        '2025 春','2024 秋','2024 春',
      ]);
      assert.equal(await termItem.locator('.sidebar-label').evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.locator('#course-sidebar [data-filter-value="2030–2031 秋季"]').click();
      await page.waitForFunction(() => document.querySelectorAll('.course-card').length === 1);
      await page.evaluate(async () => { await loadSubscriptionCatalog(); });
      assert.equal(await page.locator('#subscription-term option[value="2025–2026 秋季"]').count(), 1);
      assert.equal(await page.locator('#subscription-term option[value="2025–2026 秋季"]').textContent(), '2025 秋');
      await page.locator('#subscription-term').evaluate(node => { node.value = '2025–2026 秋季'; });
      await page.evaluate(async () => { await loadSubscriptionCatalog(); });
      assert.equal(await page.locator('#subscription-catalog .subscription-row').count(), 2);
      assert.match(await page.locator('#subscription-catalog .meta').first().innerText(), /2025 秋/);
      await page.screenshot({path:`/tmp/icourse-${mode}-terms-desktop.png`,fullPage:true});
      await page.setViewportSize({width:390,height:844});
      await page.locator('#course-sidebar-open').click();
      await page.waitForFunction(() => Math.abs(document.querySelector('.course-drawer-panel').getBoundingClientRect().left) < 0.1);
      const mobileTerm = page.locator('#course-drawer-sidebar [data-filter-value="2030–2031 秋季"] .sidebar-label');
      assert.equal(await mobileTerm.textContent(), '2030 秋');
      assert.equal(await mobileTerm.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.screenshot({path:`/tmp/icourse-${mode}-terms-mobile.png`,fullPage:true});
      await page.locator('#course-drawer-backdrop').click({position:{x:380,y:20}});
      await page.setViewportSize({width:1280,height:900});
      await page.evaluate(async () => {
        window.ICOURSE_API = window.termTestApi;
        localStorage.setItem(COURSE_FILTER_KEY, window.termTestFilter);
        courseFilter = loadCourseFilter();
        document.querySelector('#subscription-term').value = '';
        await loadCourses();
        await loadSubscriptionCatalog();
        delete window.termTestApi;
        delete window.termTestFilter;
      });
      assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme),'dark');
      if (mode === 'fork') await page.evaluate(async () => { await api('/api/local/course-sections', {method:'PUT', body:JSON.stringify({sections:[{id:'study',name:'学习区'}],revision:0})}); await loadCourseZones(); await loadCourses(); });
      // Organization is edited in place; double click survives the first click's filter update.
      assert.equal(await page.locator('#section-editor').count(),0);
      assert.equal(await page.locator('#course-sidebar .sidebar-edit').count(),0);
      assert.equal(await page.locator('#course-sidebar > nav > [data-filter-value="unassigned"] .sidebar-label').textContent(),'待整理');
      assert.equal(await page.locator('#course-sidebar .sidebar-section [data-filter-value="unassigned"]').count(),0);
      const sidebar = page.locator('#course-sidebar');
      const studyRow = sidebar.locator('[data-section-id="study"]');
      await studyRow.locator('.sidebar-item').dblclick();
      await page.locator('.section-name-input').fill('取消的名称');
      await page.evaluate(async()=>{ await refreshStatus(); await loadCourses(); });
      assert.equal(await page.locator('.section-name-input').inputValue(),'取消的名称');
      assert.equal(await page.locator('.section-name-input').evaluate(node=>node===document.activeElement),true);
      await page.locator('.section-name-input').press('Escape');
      assert.equal(await page.evaluate(()=>courseSections.find(s=>s.id==='study').name),'学习区');
      await studyRow.locator('.sidebar-item').focus();
      await page.keyboard.press('F2');
      await page.locator('.section-name-input').fill('学习');
      await page.locator('.section-name-input').press('Enter');
      await page.waitForFunction(()=>!inlineSectionEdit&&!sectionsSaving);
      await studyRow.locator('.sidebar-item').click({button:'right'});
      await page.getByRole('menuitem',{name:'新建子分区',exact:true}).click();
      await page.locator('.section-name-input').fill('英语');
      await page.locator('.section-name-input').press('Tab');
      await page.waitForFunction(()=>!inlineSectionEdit&&!sectionsSaving);
      const childId = await page.evaluate(()=>courseSections.find(s=>s.parent_id==='study').id);
      await sidebar.locator('.sidebar-add').click();
      await page.locator('.section-name-input').fill('资料库');
      await page.locator('.section-name-input').press('Enter');
      await page.waitForFunction(()=>!inlineSectionEdit&&!sectionsSaving);
      const libraryId = await page.evaluate(()=>courseSections.find(s=>s.name==='资料库').id);
      // Duplicate names stay editable, and a failed save retains the draft for retry.
      const libraryRow = sidebar.locator(`[data-section-id="${libraryId}"]`);
      await libraryRow.locator('.sidebar-item').dblclick();
      await page.locator('.section-name-input').fill('学习');
      await page.locator('.section-name-input').press('Enter');
      await page.locator('.section-inline-error').waitFor();
      assert.equal(await page.locator('.section-name-input').inputValue(),'学习');
      await page.locator('.section-name-input').press('Escape');
      await page.evaluate(()=>{
        window.sectionTestOriginalApi=window.ICOURSE_API;
        window.sectionTestApi=window.ICOURSE_API||(async(path,options)=>{
          const response=await fetch(path,{...options,headers:{'Content-Type':'application/json'}});
          const body=await response.json();
          if(!response.ok) throw new Error(body.detail||'合成接口失败');
          return body;
        });
        let fail=true;
        window.ICOURSE_API=async(path,options)=>{
          if(path==='/api/local/course-sections'&&fail){fail=false;throw new Error('合成保存失败');}
          return window.sectionTestApi(path,options);
        };
      });
      await studyRow.locator('.sidebar-item').dblclick();
      await page.locator('.section-name-input').fill('学习分类');
      await page.locator('.section-name-input').press('Enter');
      await page.getByText('合成保存失败',{exact:true}).waitFor();
      assert.equal(await page.locator('.section-name-input').inputValue(),'学习分类');
      await page.locator('.section-name-input').press('Enter');
      await page.waitForFunction(()=>!inlineSectionEdit&&!sectionsSaving);
      await page.evaluate(()=>{window.ICOURSE_API=window.sectionTestOriginalApi;delete window.sectionTestApi;delete window.sectionTestOriginalApi;});
      await sidebar.locator('[data-filter-kind="all"]').click();
      await page.waitForFunction(()=>document.querySelectorAll('.course-card').length===2);
      await page.locator('.course-card').filter({hasText:'现代思想史'}).locator('.course-drag-handle').dragTo(sidebar.locator(`[data-section-id="${childId}"] .sidebar-item`));
      await page.waitForFunction(id=>courseZones['1']?.includes(id)&&!courseZoneRequests.size,childId);
      assert.equal(await studyRow.locator('.sidebar-count').textContent(),'1');
      const grip = page.locator('.course-card').filter({hasText:'科学与社会'}).locator('.course-drag-handle');
      await grip.dragTo(libraryRow.locator('.sidebar-item'));
      await page.waitForFunction(id=>courseZones['2']?.includes(id)&&!courseZoneRequests.size,libraryId);
      assert.equal(await page.locator('.course-zone-select, .course-card select').count(),0);
      const firstCourse = page.locator('.course-card[data-course-id="1"]');
      const firstGrip = firstCourse.locator('.course-drag-handle');
      const startDesktopDrag = async (source = firstGrip) => {
        const box = await source.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + 18, box.y + box.height / 2 + 8, {steps:4});
        await page.waitForFunction(()=>courseDrag?.mode==='native');
      };
      const removeFromSection = async id => {
        await sidebar.locator(`[data-filter-value="${id}"]`).click();
        await firstGrip.waitFor();
        assert.equal(await sidebar.locator('.course-remove-target').count(),0);
        await startDesktopDrag();
        const remove = sidebar.locator('.course-remove-target');
        const box = await remove.boundingBox();
        const sidebarBox = await sidebar.boundingBox();
        assert.ok(Math.abs(box.y + box.height - sidebarBox.y - sidebarBox.height)<1);
        await page.mouse.move(box.x + box.width/2, box.y + box.height/2,{steps:8});
        await page.mouse.move(box.x + box.width/2+1, box.y + box.height/2);
        await page.waitForFunction(()=>courseDrag?.target?.classList.contains('course-remove-target'));
        await page.mouse.up();
        await page.waitForFunction(id=>!courseZones['1'].includes(id)&&!courseZoneRequests.size,id);
        assert.equal(await page.locator('.course-remove-target').count(),0);
      };
      // The entire course can be dragged; no membership editors are on the card.
      await firstCourse.dragTo(libraryRow.locator('.sidebar-item'));
      await page.waitForFunction(id=>courseZones['1']?.includes(id)&&!courseZoneRequests.size,libraryId);
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId,libraryId]);
      assert.equal(await firstCourse.locator('.course-section-tag,select').count(),0);
      await startDesktopDrag();
      const libraryBox = await libraryRow.boundingBox();
      // Hit the disclosure/spacer area: the whole row highlights.
      await page.mouse.move(libraryBox.x+8,libraryBox.y+libraryBox.height/2,{steps:8});
      await page.mouse.move(libraryBox.x+9,libraryBox.y+libraryBox.height/2);
      await page.waitForFunction(id=>courseDrag?.target?.dataset.filterValue===id && document.querySelector('.course-drag-status').textContent.includes('已在此分区'),libraryId);
      assert.equal(await libraryRow.evaluate(node=>node.classList.contains('drop-target')),true);
      await page.mouse.up();
      await page.getByText('已在此分区',{exact:true}).waitFor();
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId,libraryId]);
      // The parent count is a union, even when a course belongs to parent and child.
      await firstGrip.dragTo(studyRow.locator('.sidebar-item'));
      await page.waitForFunction(()=>courseZones['1']?.includes('study')&&!courseZoneRequests.size);
      assert.equal(await studyRow.locator('.sidebar-count').textContent(),'1');
      await removeFromSection('study');
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId,libraryId]);
      await removeFromSection(libraryId);
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId]);
      assert.equal(await firstCourse.count(),0);
      await page.getByRole('button',{name:'撤销课程分区修改',exact:true}).click();
      await page.waitForFunction(id=>courseZones['1'].includes(id)&&!courseZoneRequests.size,libraryId);
      await removeFromSection(libraryId);
      await removeFromSection(childId);
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[]);
      assert.equal(await sidebar.locator('[data-filter-value="unassigned"] .sidebar-count').textContent(),'1');
      await page.getByRole('button',{name:'撤销课程分区修改',exact:true}).click();
      await page.waitForFunction(()=>courseZones['1'].length===1&&!courseZoneRequests.size);
      await sidebar.locator('[data-filter-kind="all"]').click();
      await firstGrip.dragTo(libraryRow.locator('.sidebar-item'));
      await page.waitForFunction(()=>courseZones['1'].length===2&&!courseZoneRequests.size);
      // Inbox is automatic: dragging there never clears other memberships.
      await firstGrip.dragTo(sidebar.locator('[data-filter-value="unassigned"]'));
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId,libraryId]);
      // Archive remains exclusive, and undo restores every membership.
      await firstGrip.dragTo(sidebar.locator('[data-filter-value="archive"]'));
      await page.waitForFunction(()=>courseZones['1'][0]==='archive'&&!courseZoneRequests.size);
      assert.equal(await firstCourse.count(),0);
      await page.getByRole('button',{name:'撤销课程分区修改',exact:true}).click();
      await page.waitForFunction(()=>courseZones['1'].length===2&&!courseZoneRequests.size);
      await removeFromSection(libraryId);
      await sidebar.locator('[data-filter-kind="all"]').click();
      // Failed saves restore memberships, counts and the filtered list.
      await page.evaluate(()=>{
        window.dragOriginalApi=window.ICOURSE_API;
        window.ICOURSE_API=async(path,options)=>{
          if(path==='/api/local/course-zones'&&options?.method==='PUT') throw new Error('合成分区保存失败');
          if(window.dragOriginalApi) return window.dragOriginalApi(path,options);
          const response=await fetch(path,{...options,headers:{'Content-Type':'application/json'}});
          return response.json();
        };
      });
      await firstGrip.dragTo(libraryRow.locator('.sidebar-item'));
      await page.getByText('合成分区保存失败',{exact:true}).waitFor();
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId]);
      assert.equal(await libraryRow.locator('.sidebar-count').textContent(),'1');
      await page.evaluate(()=>{window.ICOURSE_API=window.dragOriginalApi;delete window.dragOriginalApi;});
      // Space picks up the course; arrows navigate destinations; Escape cancels.
      await firstGrip.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('Escape');
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId]);
      await firstGrip.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(()=>courseDrag),null);
      await firstGrip.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.waitForFunction(id=>courseZones['1'].includes(id)&&!courseZoneRequests.size,libraryId);
      assert.equal(await firstGrip.evaluate(node=>document.activeElement===node),true);
      await sidebar.locator(`[data-filter-value="${libraryId}"]`).click();
      await firstGrip.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('End');
      assert.equal(await page.evaluate(()=>document.activeElement.classList.contains('course-remove-target')),true);
      await page.keyboard.press('Enter');
      await page.waitForFunction(id=>!courseZones['1'].includes(id)&&!courseZoneRequests.size,libraryId);
      await studyRow.locator('.sidebar-item').click();
      await page.waitForFunction(()=>document.querySelectorAll('.course-card').length===1);
      // A parent's aggregated child course has no direct parent membership to remove.
      await firstGrip.focus();
      await page.keyboard.press('Space');
      assert.equal(await page.locator('.course-remove-target').count(),0);
      await page.keyboard.press('Escape');
      await sidebar.locator('[aria-label="折叠学习分类"]').click();
      assert.equal(await sidebar.locator(`[data-section-id="${childId}"]`).count(),0);
      await startDesktopDrag();
      const parentBox = await studyRow.boundingBox();
      await page.mouse.move(parentBox.x+parentBox.width/2,parentBox.y+parentBox.height/2,{steps:8});
      await page.mouse.move(parentBox.x+parentBox.width/2+1,parentBox.y+parentBox.height/2);
      await sidebar.locator(`[data-section-id="${childId}"]`).waitFor();
      // Hover reveals children without changing saved collapse preferences.
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.equal(await sidebar.locator(`[data-section-id="${childId}"]`).count(),0);
      await sidebar.locator('[aria-label="展开学习分类"]').click();
      await sidebar.locator('[data-filter-kind="all"]').click();
      // Hover also expands the collapsed section group, then restores it on cancel.
      await sidebar.locator('.sidebar-section-toggle').first().click();
      await startDesktopDrag();
      const headingBox = await sidebar.locator('.sidebar-section-heading').first().boundingBox();
      await page.mouse.move(headingBox.x+50,headingBox.y+headingBox.height/2,{steps:8});
      await page.mouse.move(headingBox.x+51,headingBox.y+headingBox.height/2);
      await studyRow.waitFor();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.equal(await studyRow.count(),0);
      await sidebar.locator('.sidebar-section-toggle').first().click();
      // A long sidebar scrolls continuously at its edge while remaining anchored.
      await page.evaluate(async()=>{
        window.scrollTestSections=courseSections.map(s=>({...s}));
        const extra=Array.from({length:32},(_,i)=>({id:`section-${(100+i).toString(16).padStart(32,'0')}`,name:`滚动分区 ${i+1}`}));
        const result=await api('/api/local/course-sections',{method:'PUT',body:JSON.stringify({sections:[...courseSections,...extra],revision:courseSectionsRevision})});
        applyCourseOrganization(result);
        await loadCourses();
      });
      await startDesktopDrag();
      const navBox = await sidebar.locator('.sidebar-nav').boundingBox();
      const asideBeforeScroll = await sidebar.boundingBox();
      await page.mouse.move(navBox.x+70,navBox.y+navBox.height-8,{steps:8});
      await page.mouse.move(navBox.x+71,navBox.y+navBox.height-8);
      await page.waitForFunction(()=>document.querySelector('#course-sidebar .sidebar-nav').scrollTop>120);
      const asideAfterScroll = await sidebar.boundingBox();
      assert.equal(asideAfterScroll.y,asideBeforeScroll.y);
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await page.evaluate(async()=>{
        const result=await api('/api/local/course-sections',{method:'PUT',body:JSON.stringify({sections:window.scrollTestSections,revision:courseSectionsRevision})});
        applyCourseOrganization(result);await loadCourses();delete window.scrollTestSections;
      });
      // Edge drops reorder; center drops move the complete subtree into a category.
      await libraryRow.locator('.sidebar-item').dragTo(studyRow,{targetPosition:{x:50,y:3}});
      await page.waitForFunction(id=>!sectionsSaving&&courseSections[0].id===id,libraryId);
      assert.equal(await page.evaluate(id=>courseSections.find(s=>s.id===id).parent_id,childId),'study');
      await page.getByRole('button',{name:'撤销分区移动',exact:true}).click();
      await page.waitForFunction(()=>!sectionsSaving&&courseSections[0].id==='study');
      await libraryRow.locator('.sidebar-item').dragTo(studyRow,{targetPosition:{x:50,y:3}});
      await page.waitForFunction(id=>!sectionsSaving&&courseSections[0].id===id,libraryId);
      await sidebar.locator(`[data-section-id="${childId}"] .sidebar-item`).dragTo(libraryRow.locator('.sidebar-item'));
      await page.waitForFunction(({childId,libraryId})=>!sectionsSaving&&courseSections.find(s=>s.id===childId).parent_id===libraryId,{childId,libraryId});
      await sidebar.locator(`[data-section-id="${childId}"] .sidebar-item`).dragTo(sidebar.locator('.sidebar-section-heading').first());
      await page.waitForFunction(id=>!sectionsSaving&&!courseSections.find(s=>s.id===id).parent_id,childId);
      // Context menus provide the same hierarchy operations without dragging.
      await sidebar.locator(`[data-section-id="${childId}"] .sidebar-item`).focus();
      await page.keyboard.press('Shift+F10');
      await page.getByRole('menuitem',{name:'移动到…',exact:true}).click();
      await page.getByRole('menuitem',{name:'移入 资料库',exact:true}).click();
      await page.waitForFunction(({childId,libraryId})=>!sectionsSaving&&courseSections.find(s=>s.id===childId).parent_id===libraryId,{childId,libraryId});
      await sidebar.locator('[data-filter-kind="all"]').click();
      await page.waitForFunction(()=>document.querySelectorAll('.course-card').length===2);
      assert.equal(await libraryRow.locator('.sidebar-count').textContent(),'2');
      await page.screenshot({path:`/tmp/icourse-${mode}-inline-sections-desktop.png`,fullPage:true});
      await page.setViewportSize({width:390,height:844});
      // A quick swipe scrolls; a long press picks up the course and opens the drawer.
      const touch = await context.newCDPSession(page);
      const touchGripBox = await firstGrip.boundingBox();
      const start = {x:touchGripBox.x+touchGripBox.width/2,y:touchGripBox.y+touchGripBox.height/2};
      await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
      await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      assert.equal(await page.evaluate(()=>courseDrag),null);
      await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
      await page.waitForFunction(()=>courseDrag?.mode==='touch');
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x+14,y:start.y}]});
      await page.waitForFunction(()=>Math.abs(document.querySelector('.course-drawer-panel').getBoundingClientRect().left)<.1);
      const touchTarget = page.locator(`#course-drawer-sidebar [data-section-id="${libraryId}"] .sidebar-item`);
      const targetBox = await touchTarget.boundingBox();
      const targetPoint = {x:targetBox.x+targetBox.width/2,y:targetBox.y+targetBox.height/2};
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[targetPoint]});
      await page.waitForFunction(()=>!!document.querySelector('#course-drawer-sidebar .drop-target'));
      await page.evaluate(async()=>{await refreshStatus();await loadCourses();});
      assert.equal(await firstGrip.evaluate(node=>node.isConnected),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-course-touch-drag.png`,fullPage:true});
      await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await page.waitForFunction(id=>courseZones['1'].includes(id)&&!courseZoneRequests.size,libraryId);
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId,libraryId]);
      assert.equal(await page.locator('#course-drawer').evaluate(node=>node.classList.contains('hidden')),true);
      // Ordinary content swipes scroll instead of starting a course drag.
      await page.evaluate(()=>document.querySelector('#course-list').style.minHeight='1800px');
      const openBox = await firstCourse.locator('.course-open').boundingBox();
      const swipeStart = {x:openBox.x+openBox.width/2,y:openBox.y+openBox.height/2};
      await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[swipeStart]});
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:swipeStart.x,y:swipeStart.y-75}]});
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:swipeStart.x,y:swipeStart.y-115}]});
      await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      assert.equal(await page.evaluate(()=>courseDrag),null);
      await page.waitForFunction(()=>window.scrollY>0);
      await page.evaluate(()=>{document.querySelector('#course-list').style.removeProperty('min-height');window.scrollTo(0,0);});
      // Long-pressing the course content also supports removal on a touch screen.
      await page.locator('#course-sidebar-open').click();
      await page.waitForFunction(()=>Math.abs(document.querySelector('.course-drawer-panel').getBoundingClientRect().left)<.1);
      await touchTarget.click();
      await page.waitForFunction(()=>document.querySelector('#course-drawer').classList.contains('hidden'));
      const contentBox = await firstCourse.locator('.course-open').boundingBox();
      const contentStart = {x:contentBox.x+contentBox.width/2,y:contentBox.y+contentBox.height/2};
      await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[contentStart]});
      await page.waitForFunction(()=>courseDrag?.mode==='touch');
      await page.waitForFunction(()=>Math.abs(document.querySelector('.course-drawer-panel').getBoundingClientRect().left)<.1);
      const removeBox = await page.locator('#course-drawer-sidebar .course-remove-target').boundingBox();
      assert.ok(removeBox.y+removeBox.height<=844);
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:removeBox.x+removeBox.width/2,y:removeBox.y+removeBox.height/2}]});
      await page.waitForFunction(()=>courseDrag?.target?.classList.contains('course-remove-target'));
      const previewBox = await page.locator('.course-drag-ghost').boundingBox();
      assert.ok(previewBox.y+previewBox.height<=removeBox.y);
      await page.screenshot({path:`/tmp/icourse-${mode}-touch-remove.png`,fullPage:true});
      await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await page.waitForFunction(id=>!courseZones['1'].includes(id)&&!courseZoneRequests.size,libraryId);
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId]);
      assert.equal(await page.locator('.course-remove-target').count(),0);
      await page.getByRole('button',{name:'撤销课程分区修改',exact:true}).click();
      await page.waitForFunction(id=>courseZones['1'].includes(id)&&!courseZoneRequests.size,libraryId);
      await page.locator('#course-sidebar-open').click();
      await page.waitForFunction(()=>Math.abs(document.querySelector('.course-drawer-panel').getBoundingClientRect().left)<.1);
      const mobileLibrary = page.locator(`#course-drawer-sidebar [data-section-id="${libraryId}"] .sidebar-item`);
      const mobileBox = await mobileLibrary.boundingBox();
      assert.equal(await page.locator('#course-drawer').evaluate(node=>!node.classList.contains('hidden')),true);
      await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:mobileBox.x+40,y:mobileBox.y+mobileBox.height/2}]});
      await page.getByRole('menu',{name:'资料库 的操作',exact:true}).waitFor();
      await page.evaluate(async()=>{ await refreshStatus(); await loadCourses(); });
      await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      const menuBox=await page.locator('.section-context-menu').boundingBox();
      assert.equal(menuBox.x>=0&&menuBox.x+menuBox.width<=390,true);
      assert.equal(await page.locator('#course-drawer').evaluate(node=>!node.classList.contains('hidden')),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-inline-sections-mobile.png`,fullPage:true});
      await page.getByRole('menuitem',{name:'删除分区',exact:true}).click();
      await page.waitForFunction(id=>!sectionsSaving&&!courseSections.some(s=>s.id===id),libraryId);
      await page.getByRole('button',{name:'撤销删除分区',exact:true}).waitFor();
      assert.deepEqual(await page.evaluate(()=>courseZones['2']),[]);
      assert.equal(await page.evaluate(id=>courseSections.find(s=>s.id===id).parent_id||null,childId),null);
      assert.equal(await page.evaluate(id=>courseZones['1']?.includes(id),childId),true);
      await page.getByRole('button',{name:'撤销删除分区',exact:true}).click();
      await page.waitForFunction(({childId,libraryId})=>!sectionsSaving&&courseZones['2']?.includes(libraryId)&&courseSections.find(s=>s.id===childId).parent_id===libraryId,{childId,libraryId});
      assert.deepEqual(await page.evaluate(()=>courseZones['1']),[childId,libraryId]);
      await touch.detach();
      await page.locator('#course-drawer-backdrop').click({position:{x:380,y:20}});
      await page.setViewportSize({width:1280,height:900});
      // Restore the fixture for the remaining course/note workflow checks.
      await page.evaluate(async()=>{
        const result=await api('/api/local/course-sections',{method:'PUT',body:JSON.stringify({sections:[{id:'study',name:'学习区'}],revision:courseSectionsRevision})});
        applyCourseOrganization(result);
        await loadCourses();
      });
      await page.locator('.course-card').filter({hasText:'现代思想史'}).locator('.course-drag-handle').dragTo(sidebar.locator('[data-section-id="study"] .sidebar-item'));
      await page.waitForFunction(()=>courseZones['1']?.includes('study')&&!courseZoneRequests.size);
      await page.locator('#course-sidebar [data-filter-kind="zone"][data-filter-value="study"]').click();
      await page.waitForFunction(()=>document.querySelectorAll('.course-card').length===1);
      assert.equal(await page.locator('.course-card').count(),1);
      await page.locator('.course-open').click();
      await page.locator('.lecture-open').first().waitFor();
      assert.match(await page.locator('.lecture-open').first().innerText(), /第6-8节/);
      assert.equal(await page.getByText('暂无录播',{exact:true}).count(),1);
      assert.equal(await page.getByText('no playable video URL',{exact:true}).count(),0);
      assert.equal(await page.getByText(/尚未取得录播地址；更新后将自动复查/).count(),1);
      assert.equal(await page.getByText(/下次.*复查/).count(),0);
      assert.equal(await page.getByText(/官方转录 · 直接采用平台文字.*课件提示：课件清单读取失败/).count(),1);
      assert.equal(await page.evaluate(() => lectureStateLabel({error_stage:'video_access'})), '录播无权限');
      assert.equal(await page.evaluate(() => lectureStateLabel({error_stage:'video'})), '录播准备待重试');
      // Manual holiday labels keep the row, hide its failure and survive refresh.
      const holidayCard = page.locator('.lecture-card[data-sub-id="13"]');
      assert.equal(await holidayCard.locator('.state-badge.failed').count(),1);
      await holidayCard.locator('.lecture-more-button').click();
      await page.getByRole('menuitem',{name:'标记放假',exact:true}).click();
      await page.waitForFunction(()=>lectureHolidays.has('13')&&!lectureHolidaySaving);
      assert.equal(await holidayCard.locator('.state-badge.holiday').textContent(),'放假');
      assert.equal(await holidayCard.locator('.state-badge.failed').count(),0);
      assert.equal(await holidayCard.getByText(/当前账号未选/).count(),0);
      assert.equal(await page.locator('.state-badge.ready').count(),2);
      assert.equal(await page.locator('.state-badge.novideo').count(),1);
      await page.evaluate(async()=>{lectureHolidays.clear();await loadLectureHolidays();await openCourse(currentCourse);});
      assert.equal(await holidayCard.locator('.state-badge.holiday').count(),1);
      await page.screenshot({path:`/tmp/icourse-${mode}-manual-holiday.png`,fullPage:true});
      await page.getByRole('button',{name:'撤销放假标记修改',exact:true}).click();
      await page.waitForFunction(()=>!lectureHolidays.has('13')&&!lectureHolidaySaving);
      assert.equal(await holidayCard.locator('.state-badge.failed').count(),1);
      assert.equal(await holidayCard.getByText(/当前账号未选/).count(),1);
      // Right-click and keyboard access act on only the selected lecture.
      await holidayCard.click({button:'right'});
      await page.keyboard.press('Escape');
      assert.equal(await holidayCard.locator('.lecture-more-button').evaluate(node=>document.activeElement===node),true);
      await holidayCard.locator('.lecture-open').focus();
      await page.keyboard.press('Shift+F10');
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>lectureHolidays.has('13')&&!lectureHolidaySaving);
      await holidayCard.locator('.lecture-more-button').click();
      await page.getByRole('menuitem',{name:'取消放假标记',exact:true}).click();
      await page.waitForFunction(()=>!lectureHolidays.has('13')&&!lectureHolidaySaving);
      // A failed save leaves the original error visible.
      await page.evaluate(()=>{
        window.holidayOriginalApi=window.ICOURSE_API;
        window.ICOURSE_API=async(path,options)=>{
          if(path==='/api/local/lecture-holidays'&&options?.method==='PUT') throw new Error('合成放假保存失败');
          if(window.holidayOriginalApi) return window.holidayOriginalApi(path,options);
          const response=await fetch(path,{...options,headers:{'Content-Type':'application/json'}});
          if(!response.ok) throw new Error('API error');
          return response.json();
        };
      });
      await holidayCard.locator('.lecture-more-button').click();
      await page.getByRole('menuitem',{name:'标记放假',exact:true}).click();
      await page.getByText('合成放假保存失败',{exact:true}).waitFor();
      assert.equal(await holidayCard.locator('.state-badge.failed').count(),1);
      await page.evaluate(()=>{window.ICOURSE_API=window.holidayOriginalApi;delete window.holidayOriginalApi;});
      // Touch long-press opens the same inline menu without opening the note.
      await page.setViewportSize({width:390,height:844});
      await holidayCard.scrollIntoViewIfNeeded();
      const holidayTouch = await context.newCDPSession(page);
      const holidayBox = await holidayCard.locator('.lecture-open').boundingBox();
      await holidayTouch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:holidayBox.x+40,y:holidayBox.y+holidayBox.height/2}]});
      await page.getByRole('menuitem',{name:'标记放假',exact:true}).waitFor();
      await holidayTouch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      assert.equal(await page.evaluate(()=>activeView),'lectures');
      const holidayMenuBox = await page.locator('.lecture-context-menu').boundingBox();
      assert.ok(holidayMenuBox.x>=0&&holidayMenuBox.x+holidayMenuBox.width<=390);
      await page.getByRole('menuitem',{name:'标记放假',exact:true}).click();
      await page.waitForFunction(()=>lectureHolidays.has('13')&&!lectureHolidaySaving);
      await page.screenshot({path:`/tmp/icourse-${mode}-manual-holiday-mobile.png`,fullPage:true});
      await holidayCard.locator('.lecture-more-button').click();
      await page.getByRole('menuitem',{name:'取消放假标记',exact:true}).click();
      await page.waitForFunction(()=>!lectureHolidays.has('13')&&!lectureHolidaySaving);
      await holidayTouch.detach();
      await page.setViewportSize({width:1280,height:900});
      await page.locator('.lecture-open').filter({hasText:'第11-12节'}).click();
      await page.locator('.summary-version-choice').first().waitFor();
      // Three stored reruns plus the distinct active summary must all remain selectable.
      assert.equal(await page.locator('.summary-version-choice').count(),4);
      await page.locator('.summary-version-choice').last().locator('input').check();
      assert.equal(await page.locator('.summary-version-panel').count(),2);
      assert.equal(await page.evaluate(()=>window.pwned),undefined);
      await page.evaluate(() => {
        const preview = document.createElement('div');
        preview.id = 'note-color-check';
        preview.className = 'summary';
        preview.innerHTML = renderMarkdown('## 主标题\n\n### 次级标题\n\n正文与**重点**，以及 `code`。\n\n> 引用内容');
        document.querySelector('#detail-content').append(preview);
      });
      const noteColors = () => page.evaluate(() => {
        const color = selector => getComputedStyle(document.querySelector(`#note-color-check ${selector}`)).color;
        return {
          title: color('h2'), subtitle: color('h3'), emphasis: color('strong'), code: color('code'), quote: color('blockquote'),
          emphasisWeight: getComputedStyle(document.querySelector('#note-color-check strong')).fontWeight,
          quoteBackground: getComputedStyle(document.querySelector('#note-color-check blockquote')).backgroundColor,
        };
      });
      assert.deepEqual(await noteColors(), {
        title:'rgb(155, 200, 241)', subtitle:'rgb(155, 200, 241)', emphasis:'rgb(253, 164, 175)', emphasisWeight:'400',
        code:'rgb(155, 200, 241)', quote:'rgb(161, 163, 169)', quoteBackground:'rgba(0, 0, 0, 0)',
      });
      await page.locator('#theme-toggle').click();
      assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme),'light');
      assert.deepEqual(await noteColors(), {
        title:'rgb(33, 97, 166)', subtitle:'rgb(33, 97, 166)', emphasis:'rgb(180, 35, 24)', emphasisWeight:'400',
        code:'rgb(33, 97, 166)', quote:'rgb(116, 121, 131)', quoteBackground:'rgba(0, 0, 0, 0)',
      });
      await page.locator('#theme-toggle').click();
      await page.locator('#note-color-check').evaluate(node => node.remove());
      const markdown = await page.evaluate(()=>renderMarkdown('| A | B |\n| --- | --- |\n| x | y |\n\n$P_n$ <img src=x onerror=alert(1)>'));
      assert.match(markdown, /<table>/);
      assert.match(markdown, /P_n/);
      assert.ok(!markdown.includes('<img'));
      await page.evaluate(async()=>{
        await api('/api/local/lecture-names',{method:'PUT',body:JSON.stringify({sub_id:'10',name:'自定义名称'})});
        await loadLectureNames(); await openLecture('10');
      });
      assert.equal(await page.locator('#detail-title').innerText(),'自定义名称');
      await page.locator('#detail-data-actions').click();
      await page.locator('#data-actions-dialog').waitFor();
      assert.equal(await page.locator('#data-actions-all').isChecked(),false);
      await page.locator('#data-export-button').click();
      await page.locator('#data-actions-dialog').waitFor({state:'hidden'});
      assert.equal(dispatches.at(-1).body.inputs.sub_ids,'10');
      assert.equal(dispatches.at(-1).body.inputs.export_type,'PDF');
      assert.match(await page.locator('#message').innerText(), /Artifacts.*下载文件/);
      await page.locator('.desktop-nav [data-view="search"]').click();
      for (const domain of ['title', 'summary', 'transcript']) await page.locator(`[data-domain="${domain}"]`).click();
      await page.locator('#search').fill('关键词');
      await page.locator('.search-card').waitFor();
      assert.match(await page.locator('.search-card').innerText(),/专属 OCR/);
      await page.locator('.search-card').click();
      await page.locator('#detail-content .ppt').waitFor();
      assert.match(await page.locator('#detail-content').innerText(),/专属 OCR/);
      await page.locator('.desktop-nav [data-view="search"]').click();
      await page.locator('[data-domain="summary"]').click();
      await page.locator('#search').fill('分页关键词');
      await page.waitForFunction(()=>document.querySelector('#search-meta').textContent==='共 45 条结果 · 第 1–20 条');
      assert.equal(await page.locator('.search-card').count(),20);
      const firstSearchPage = await page.locator('.search-card h2').allTextContents();
      assert.equal(await page.locator('#search-pagination').getByRole('button',{name:'上一页'}).isDisabled(),true);
      await page.locator('#search-pagination').getByRole('button',{name:'下一页'}).click();
      await page.waitForFunction(()=>document.querySelector('#search-meta').textContent==='共 45 条结果 · 第 21–40 条');
      assert.equal(await page.locator('.search-card').count(),20);
      assert.equal((await page.locator('.search-card h2').allTextContents()).some(title=>firstSearchPage.includes(title)),false);
      await page.locator('#search-pagination').getByRole('button',{name:'上一页'}).click();
      await page.waitForFunction(()=>document.querySelector('#search-pagination input')?.value==='1' && document.querySelector('#search-results').getAttribute('aria-busy')==='false');
      assert.deepEqual(await page.locator('.search-card h2').allTextContents(),firstSearchPage);
      await page.locator('#search-pagination input').fill('3');
      await page.locator('#search-pagination input').press('Enter');
      await page.waitForFunction(()=>document.querySelector('#search-meta').textContent==='共 45 条结果 · 第 41–45 条');
      assert.equal(await page.locator('.search-card').count(),5);
      assert.equal(await page.locator('#search-pagination').getByRole('button',{name:'下一页'}).isDisabled(),true);
      await page.locator('#search-pagination input').fill('0');
      await page.locator('#search-pagination input').press('Enter');
      assert.equal(await page.locator('#search-pagination input').inputValue(),'3');
      await page.locator('#search-course').selectOption('1');
      await page.waitForFunction(()=>document.querySelector('#search-results').textContent==='没有找到匹配内容。');
      assert.equal(await page.locator('#search-pagination').isVisible(),false);
      await page.locator('#search-course').selectOption('2');
      await page.waitForFunction(()=>document.querySelector('#search-meta').textContent==='共 45 条结果 · 第 1–20 条');
      // A failed page keeps the current results, and retry requests the failed page.
      await page.evaluate(()=>{
        window.originalSearchApi = api;
        api = async (path,options) => {
          if (path.startsWith('/api/local/search') && new URL(path,location.href).searchParams.get('page')==='2') throw new Error('合成搜索请求失败');
          return window.originalSearchApi(path,options);
        };
      });
      await page.locator('#search-pagination').getByRole('button',{name:'下一页'}).click();
      await page.locator('#search-retry').waitFor();
      assert.equal(await page.locator('.search-card').count(),20);
      assert.equal(await page.locator('#search-pagination input').inputValue(),'1');
      await page.evaluate(()=>{api=window.originalSearchApi;});
      await page.locator('#search-retry').click();
      await page.waitForFunction(()=>document.querySelector('#search-meta').textContent==='共 45 条结果 · 第 21–40 条');
      // Clearing the query invalidates a pending page before the debounce runs.
      await page.evaluate(()=>{
        api = async (path,options) => {
          if (path.startsWith('/api/local/search')) {
            const result = await window.originalSearchApi(path,options);
            await new Promise(resolve=>{window.releaseSearchPage=resolve;});
            return result;
          }
          return window.originalSearchApi(path,options);
        };
      });
      await page.locator('#search-pagination').getByRole('button',{name:'下一页'}).click();
      await page.waitForFunction(()=>Boolean(window.releaseSearchPage));
      await page.locator('#search').fill('');
      await page.evaluate(async()=>{window.releaseSearchPage(); await new Promise(resolve=>setTimeout(resolve,0)); api=window.originalSearchApi;});
      assert.equal(await page.locator('.search-card').count(),0);
      assert.equal(await page.locator('#search-pagination').isVisible(),false);
      await page.locator('#search').fill('分页关键词');
      await page.waitForFunction(()=>document.querySelector('#search-meta').textContent==='共 45 条结果 · 第 1–20 条');
      await page.setViewportSize({width:390,height:844});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-search-mobile.png`,fullPage:true});
      await page.setViewportSize({width:1280,height:900});
      await page.locator('#search').fill('');
      await page.waitForFunction(()=>document.querySelector('#search-results').textContent==='输入关键词后开始搜索。');
      await page.locator('.desktop-nav [data-view="subscriptions"]').click();
      await page.locator('#subscription-list').getByRole('button',{name:'暂停现代思想史的自动检查',exact:true}).click();
      await page.waitForFunction(()=>pausedCourseIds.has('1'));
      assert.match(await page.locator('#subscription-list').innerText(), /下次核对并补齐/);
      assert.equal(await page.locator('#subscription-check-status').innerText(),'0 门自动检查 · 1 门已暂停');
      assert.equal((await page.evaluate(()=>subscribedCourseIds)).includes('1'),true);
      await page.setViewportSize({width:390,height:844});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-paused-mobile.png`,fullPage:true});
      await page.setViewportSize({width:1280,height:900});
      // A default subscription run skips paused courses; explicit IDs still work.
      await page.locator('.desktop-nav [data-view="run"]').click();
      const history = page.locator('#run-history-list');
      const blockedTask = history.locator('[data-task-key="cloud:42"]');
      await blockedTask.locator('.status-action_required').waitFor();
      await blockedTask.locator('summary').click();
      assert.match(await blockedTask.innerText(), /需在 GitHub 处理.*在 GitHub 查看原因/s);
      assert.equal(await blockedTask.getByRole('link').getAttribute('href'), blockedRun.html_url);
      assert.deepEqual(approvalRequests, []);
      assert.equal(await page.locator('#run-custom').isVisible(),false);
      const pausedDispatchCount = dispatches.length;
      await page.locator('#run-button').click();
      await page.getByText('没有可更新的订阅课程',{exact:false}).waitFor();
      assert.equal(dispatches.length, pausedDispatchCount);
      await page.locator('.desktop-nav [data-view="subscriptions"]').click();
      await page.locator('#subscription-list').getByRole('button',{name:'恢复现代思想史的自动检查',exact:true}).click();
      await page.waitForFunction(()=>!pausedCourseIds.has('1'));
      assert.equal(await page.locator('#subscription-check-status').innerText(),'1 门自动检查 · 0 门已暂停');
      // Term completion uses real sql.js data; incomplete notes and a new
      // semester reactivate discovery instead of inheriting an old stop.
      if (mode === 'fork') {
        await page.evaluate(async () => {
          const db = window.ICS.db;
          db.queryAll('BEGIN');
          db.queryAll("UPDATE all_courses SET term='2025-20262' WHERE course_id='1'");
          db.queryAll("UPDATE lectures SET date='2026-06-30',summary='完整笔记',processed_at='2026-07-01' WHERE course_id='1'");
          db.queryAll("INSERT OR REPLACE INTO meta VALUES ('auto_check_finished_terms', ?)", [JSON.stringify({'1':'2026-08-01'})]);
          window.savedCourseToday = window.ICS.courseToday;
          window.ICS.courseToday = () => '2026-10-12';
          const state = await api('/api/local/subscriptions');
          if (!state.courses[0].auto_check_stopped) throw new Error('complete ended course should stop');
          db.queryAll("UPDATE lectures SET summary=NULL WHERE sub_id='12'");
          if ((await api('/api/local/subscriptions')).courses[0].auto_check_stopped) throw new Error('deferred missing note should keep checking');
          const countBefore = (await api('/api/local/status')).database.ready;
          db.queryAll("UPDATE lectures SET summary=' \n',processed_at='2099-01-01' WHERE sub_id='12'");
          if ((await api('/api/local/subscriptions')).courses[0].auto_check_stopped) throw new Error('blank note should keep checking');
          const stats = (await api('/api/local/status')).database;
          if (stats.ready !== countBefore || stats.latest_note_at === '2099-01-01') throw new Error('blank note counted as ready');
          db.queryAll("UPDATE lectures SET summary='完整笔记' WHERE sub_id='12'");
          db.queryAll("UPDATE all_courses SET term='2026-20271' WHERE course_id='1'");
          if ((await api('/api/local/subscriptions')).courses[0].auto_check_stopped) throw new Error('new term should keep checking');
          db.queryAll('ROLLBACK');
          window.ICS.courseToday = window.savedCourseToday;
        });
      }
      await page.evaluate(() => {
        window.savedSubscriptionCourses = subscriptionCourses;
        window.savedStoppedRunSelection = {input:$('#single-run-ids').value,
          ids:[...rerunSelectedCourseIds], priority:[...runPriorityIds]};
        subscriptionCourses = subscriptionCourses.map(course => ({...course, term:'2025-20262',
          auto_check_stopped:true, summary_count:course.total_count, pending_count:0, blocked_count:0}));
        renderSubscriptions();
      });
      assert.match(await page.locator('#subscription-list').innerText(), /已结课.*笔记齐全.*自动停止检查/);
      assert.equal(await page.locator('#subscription-check-status').innerText(),'0 门自动检查 · 0 门已暂停 · 1 门已自动停止');
      await page.setViewportSize({width:390,height:844});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-auto-stopped-mobile.png`,fullPage:true});
      await page.locator('#subscription-list').getByRole('button',{name:'检查一次现代思想史',exact:true}).click();
      await page.waitForFunction(()=>activeView==='run' && rerunSelectedCourseIds.has('1'));
      assert.equal(await page.locator('#run-kind').inputValue(),'process');
      await page.evaluate(() => {
        subscriptionCourses=window.savedSubscriptionCourses;
        $('#single-run-ids').value=window.savedStoppedRunSelection.input;
        rerunSelectedCourseIds.clear();
        window.savedStoppedRunSelection.ids.forEach(id=>rerunSelectedCourseIds.add(id));
        runPriorityIds=window.savedStoppedRunSelection.priority;
      });
      await page.setViewportSize({width:1280,height:900});
      await page.locator('.desktop-nav [data-view="subscriptions"]').click();
      await page.locator('#subscription-query').fill('目录课程');
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 207 门课程 · 第 1–20 条');
      // Removing the only row on the last subscribed page returns to the preceding page.
      await page.evaluate(()=>{
        window.originalSubscriptions = {ids:subscribedCourseIds,courses:subscriptionCourses,save:queueSubscriptionSave};
        subscriptionCourses = Array.from({length:21},(_,i)=>({course_id:`subscribed-${i}`,title:`已订阅课程 ${i}`}));
        subscribedCourseIds = subscriptionCourses.map(row=>row.course_id);
        queueSubscriptionSave = () => {};
        renderSubscriptions();
      });
      assert.equal(await page.locator('#subscription-list .subscription-row').count(),20);
      await page.locator('#subscription-pagination').getByRole('button',{name:'下一页'}).click();
      assert.equal(await page.locator('#subscription-list .subscription-row').count(),1);
      await page.locator('#subscription-list .subscription-action.remove').click();
      assert.equal(await page.locator('#subscription-list .subscription-row').count(),20);
      assert.equal(await page.locator('#subscription-pagination input').inputValue(),'1');
      await page.evaluate(()=>{
        subscribedCourseIds=window.originalSubscriptions.ids;
        subscriptionCourses=window.originalSubscriptions.courses;
        queueSubscriptionSave=window.originalSubscriptions.save;
        renderSubscriptions();
      });
      assert.equal(await page.locator('#subscription-catalog .subscription-row').count(),20);
      const firstCatalogPage = await page.evaluate(()=>catalogRows.map(row=>row.course_id));
      assert.equal(await page.locator('#subscription-catalog-pagination').getByRole('button',{name:'上一页'}).isDisabled(),true);
      await page.locator('#subscription-catalog-pagination').getByRole('button',{name:'下一页'}).click();
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 207 门课程 · 第 21–40 条');
      assert.equal(await page.locator('#subscription-catalog .subscription-row').count(),20);
      assert.equal((await page.evaluate(()=>catalogRows.map(row=>row.course_id))).some(id=>firstCatalogPage.includes(id)),false);
      await page.locator('#subscription-catalog-pagination').getByRole('button',{name:'上一页'}).click();
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 207 门课程 · 第 1–20 条');
      assert.deepEqual(await page.evaluate(()=>catalogRows.map(row=>row.course_id)),firstCatalogPage);
      await page.locator('#subscription-catalog-pagination input').fill('11');
      await page.locator('#subscription-catalog-pagination input').press('Enter');
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 207 门课程 · 第 201–207 条');
      assert.equal(await page.locator('#subscription-catalog .subscription-row').count(),7);
      assert.equal(await page.locator('#subscription-catalog-pagination').getByRole('button',{name:'下一页'}).isDisabled(),true);
      await page.locator('#subscription-catalog .subscription-row').last().getByRole('button',{name:'单次运行',exact:true}).click();
      await verifyRunPage(page, mode, history, blockedTask);
      await page.locator('.desktop-nav [data-view="subscriptions"]').click();
      await page.locator('#subscription-term').selectOption('2026-春');
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 2 门课程 · 第 1–2 条');
      await page.locator('#subscription-term').selectOption('2026-秋');
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 205 门课程 · 第 1–20 条');
      for (const q of ['独特教师','独特学院','field-id']) {
        await page.locator('#subscription-query').fill(q);
        await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 1 门课程 · 第 1–1 条');
        assert.equal(await page.evaluate(()=>catalogRows[0].course_id),'field-id');
      }
      await page.locator('#subscription-query').fill('不存在的课程');
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog').textContent==='没有匹配的课程。');
      assert.equal(await page.locator('#subscription-catalog-status').innerText(),'共 0 门课程');

      // A response from the previous query must not replace a newer result.
      await page.evaluate(()=>{
        window.catalogOriginalApi = api;
        api = async (path, options) => {
          if (path.startsWith('/api/local/subscription-catalog') && new URL(path,location.href).searchParams.get('q')==='目录课程') {
            const result = await window.catalogOriginalApi(path,options);
            await new Promise(resolve=>{window.releaseCatalogSearch=resolve;});
            return result;
          }
          return window.catalogOriginalApi(path,options);
        };
      });
      await page.locator('#subscription-query').fill('目录课程');
      await page.waitForFunction(()=>Boolean(window.releaseCatalogSearch));
      await page.locator('#subscription-query').fill('field-id');
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 1 门课程 · 第 1–1 条');
      await page.evaluate(async()=>{window.releaseCatalogSearch(); await new Promise(resolve=>setTimeout(resolve,0)); api=window.catalogOriginalApi;});
      assert.equal(await page.evaluate(()=>catalogRows[0].course_id),'field-id');
      assert.equal(await page.locator('#subscription-catalog-status').innerText(),'共 1 门课程 · 第 1–1 条');

      // An initial failure offers retry, which starts at page one.
      await page.evaluate(()=>{
        api = async (path,options) => {
          if (path.startsWith('/api/local/subscription-catalog')) throw new Error('合成目录请求失败');
          return window.catalogOriginalApi(path,options);
        };
      });
      await page.locator('#subscription-query').fill('目录课程');
      await page.locator('#subscription-catalog-retry').getByText('重试',{exact:true}).waitFor();
      await page.evaluate(()=>{api=window.catalogOriginalApi;});
      await page.locator('#subscription-catalog-retry').click();
      await page.waitForFunction(()=>document.querySelector('#subscription-catalog-status').textContent==='共 205 门课程 · 第 1–20 条');
      await page.setViewportSize({width:390,height:844});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-subscriptions-mobile.png`,fullPage:true});
      await page.setViewportSize({width:390,height:844});
      await page.locator('#mobile-nav [data-view="courses"]').click();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.screenshot({path:`/tmp/icourse-${mode}-mobile.png`,fullPage:true});
      await page.setViewportSize({width:1280,height:900});
      await page.screenshot({path:`/tmp/icourse-${mode}-desktop.png`,fullPage:true});
      if(mode==='local') {
        await page.evaluate(async()=>{selectedSummaryVersionKeys.clear();await openLecture('10');});
        const original = lecture.summary;
        lecture.summary='本地任务自动出现的新笔记';localRevision++;
        await page.waitForFunction(()=>document.querySelector('#detail-content').textContent.includes('本地任务自动出现的新笔记'),{},{timeout:12000});
        lecture.summary=original;
      }
      if(mode==='fork') {
        assert.equal(await page.locator('#settings-obsidian-button').isVisible(),false);
        assert.equal(await page.evaluate(()=>localStorage.getItem('ics_creds')),null);
        const unchanged=await page.evaluate(()=>window.ICOURSE_API('/api/local/sync',{method:'POST'}));
        assert.equal(unchanged.unchanged,true);
        version='commit-2';missingShard=true;
        const failed=await page.evaluate(async()=>{try{await window.ICOURSE_API('/api/local/sync',{method:'POST'});return '';}catch(e){return e.message;}});
        assert.match(failed,/缺少分片/);
        assert.equal((await page.evaluate(()=>window.ICOURSE_API('/api/local/courses'))).length,2);
        const filtered = await page.evaluate(()=>window.ICOURSE_API('/api/local/search?q=理论%20实践&domains=summary&course_id=1&page_size=1'));
        assert.equal(filtered.total,1);
        assert.equal(filtered.results[0].sub_id,'10');
        assert.equal(filtered.has_more,false);
        const missed = await page.evaluate(()=>window.ICOURSE_API('/api/local/search?q=理论%20缺失&domains=summary'));
        assert.equal(missed.total,0);
        missingShard=false;legacy=true;version='commit-3';
        await page.evaluate(()=>window.ICOURSE_API('/api/local/sync',{method:'POST'}));
        assert.equal((await page.evaluate(()=>window.ICOURSE_API('/api/local/lectures/10'))).summary_versions.length,3);
        const badLogin=await page.evaluate(async()=>{try{await window.ICOURSE_API('/api/local/configure',{method:'POST',body:JSON.stringify({owner:'alice',repo:'fork',token:'synthetic-token',stuid:'student',uispsw:'wrong'})});return '';}catch(e){return e.message;}});
        assert.ok(badLogin);
        assert.equal((await page.evaluate(()=>window.ICOURSE_API('/api/local/status'))).database_ready,true);
        await page.evaluate(()=>window.ICOURSE_API('/api/local/summary-reruns',{method:'POST',body:JSON.stringify({course_ids:['1'],provider:'test',model:'model-a'})}));
        assert.equal(dispatches.at(-1).body.inputs.resummarize_sub_ids,'11,10');
        await page.evaluate(async()=>{selectedSummaryVersionKeys.clear();await openLecture('10');});
        database.run("UPDATE lectures SET summary='云端任务自动出现的新笔记', processed_at='2026-10-09' WHERE sub_id='10'");
        blobs.indexLive=blobs.index;blobs.shardLive=encrypt(zlib.gzipSync(Buffer.from(database.export())));
        liveShard=true;legacy=false;version='commit-live';
        await page.waitForFunction(()=>document.querySelector('#detail-content').textContent.includes('云端任务自动出现的新笔记'),{},{timeout:30000});
        await page.locator('.desktop-nav [data-view="settings"]').click();
        await page.locator('#forget-credentials-button').click();
        await page.locator('#setup:not(.hidden)').waitFor();
        assert.equal(await page.locator('#detail-content').innerText(),'');
      }
      if (mode==='local') {
        await page.setViewportSize({width:1280,height:900});
        await page.locator('.desktop-nav [data-view="courses"]').click();
        await page.locator('#course-sidebar [data-filter-kind="all"]').click();
        await page.locator('.course-card[data-course-id="2"] .course-more-button').click();
        await page.getByRole('menuitem',{name:'删除…',exact:true}).click();
        localDeleteRejected = true;
        await page.locator('#data-delete-button').click();
        await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('合成删除提交失败'));
        assert.equal(await page.locator('#data-actions-dialog').isVisible(),true);
        assert.equal(await page.locator('.course-card[data-course-id="2"]').count(),1);
        localDeleteRejected = false;
        await page.locator('#data-delete-button').click();
        await page.waitForFunction(()=>!document.querySelector('.course-card[data-course-id="2"]'));
        assert.equal(dispatches.at(-1).body.inputs.course_ids,'2');
        assert.equal(dispatches.at(-1).body.inputs.sub_ids,'');
        await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('本机所选资料已删除'));
        assert.match(await page.locator('#message').innerText(),/本机所选资料已删除/);
        await page.reload();
        await page.locator('.course-card[data-course-id="1"]').waitFor();
        assert.equal(await page.locator('.course-card[data-course-id="2"]').count(),0);
        await page.evaluate(()=>openLecture('10'));
        await page.locator('#detail-data-actions').click();
        await page.locator('#data-delete-button').click();
        await page.waitForFunction(()=>document.querySelector('#view-lectures:not(.hidden)'));
        assert.equal(dispatches.at(-1).body.inputs.sub_ids,'10');
        assert.equal(await page.locator('.lecture-card[data-sub-id="10"]').count(),0);
        assert.equal(await page.locator('.lecture-card[data-sub-id="11"]').count(),1);
        assert.equal(await page.locator('#continue-reading').isVisible(),false);
        deletedLocalCourses.clear(); deletedLocalLectures.clear();
      }
      assert.deepEqual(errors,[]);
      assert.deepEqual(approvalRequests,[]);
      await page.close();
      console.log(`${mode}: shared UI, zones, ordering, versions, export, search, catalog, run queue, backend selection, live note refresh, mobile layout passed`);
    }
    if (process.env.SEA_TEST_RUN_ONLY !== '1') console.log('Pages: encrypted shards, legacy decryption, rollback, rerun, logout passed');
  } catch (error) {
    if (lastPage && !lastPage.isClosed()) {
      await lastPage.screenshot({path:'/tmp/icourse-browser-failure.png',fullPage:true});
      console.error(await lastPage.evaluate(()=>({sections:courseSections,saving:sectionsSaving,
        edit:inlineSectionEdit?{id:inlineSectionEdit.id,name:inlineSectionEdit.name,error:inlineSectionEdit.error}:null,
        message:document.querySelector('#message').textContent,drag:sectionDragId,
        courseDrag:courseDrag?{mode:courseDrag.mode,point:courseDrag.point,target:courseDrag.target?.outerHTML,
          hit:courseDrag.point?document.elementFromPoint(courseDrag.point.x,courseDrag.point.y)?.outerHTML:null}:null})));
    }
    throw error;
  } finally {
    if(browser) await browser.close();
    await new Promise(resolve=>server.close(resolve));
    database.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
