// 路由的数据预取：鼠标停在链接上就开始取，点下去时多半已经到了。
// 数据仍只放在 TanStack Query 里；这里只负责提前取，页面照旧用 useQuery 读。
import type { QueryExecuteOptions, QueryKey } from "@tanstack/react-query";
import {
  authMetaQuery,
  ladderQuery,
  type LibrarySearch,
  libraryFilter,
  libraryGames,
  libraryQuery,
  overviewQuery,
  PUBLIC_LADDER_GAME,
  queryClient,
  runGamesQuery,
  runQuery,
  runTimingQuery,
} from "./api";
import { isDemoId } from "./demo";
import { demoMode } from "./store";

/** 看示例时页面不连真实服务，也就不预取。 */
const demo = () => import.meta.env.DEV && demoMode.get();

/**
 * 打开网站的第一屏不等数据：路由在 loader 结束前连页眉都不画，
 * 所以第一次只发请求就返回，页面自己显示占位。页眉挂上之后再按下面的规则等。
 */
let booted = false;
export const markBooted = () => {
  booted = true;
};

/** 取数据，出错不抛：错误留在查询里，由页面按原样写出“加载失败”。 */
const get = <T, K extends QueryKey>(options: QueryExecuteOptions<T, Error, T, T, K>) =>
  queryClient.query(options).catch(() => null);

/**
 * 缓存里已有数据就不挡路：先换页，旧数据过期了在后台刷新。
 * 第一次取才等它，换页时不会先闪一下“正在加载”。
 */
function warm<T, K extends QueryKey>(options: QueryExecuteOptions<T, Error, T, T, K>) {
  const cached = queryClient.getQueryData<T>(options.queryKey);
  const pending = get(options);
  return cached === undefined && booted ? pending : cached;
}

export async function overviewLoader() {
  if (demo()) return;
  await warm(overviewQuery);
}

export async function runLoader(id: string, tab?: string) {
  if (demo() || isDemoId(id)) return;
  // 资源页的每轮用时、棋谱页的样局不在档案里；链接直接指向这两页时顺手开始取，不等
  if (tab === "usage") void get(runTimingQuery(id));
  if (tab === "games") void queryClient.infiniteQuery(runGamesQuery(id)).catch(() => null);
  // 档案页的公开天梯名次也要先到，不然它会在档案出现之后再把一行顶出来
  const known = queryClient.getQueryData(overviewQuery.queryKey)?.runs.find((r) => r.id === id)?.game;
  const run = warm(runQuery(id));
  // 首页已有这条线：档案接口仍有几百 KB，不等它，页面先用首页的数据画出档案头
  if (known) return void warm(ladderQuery(known));
  const game = (await run)?.run.game;
  if (game) await warm(ladderQuery(game));
}

export async function ladderLoader() {
  if (demo()) return;
  await Promise.all([warm(ladderQuery(PUBLIC_LADDER_GAME)), warm(overviewQuery)]);
}

export async function gamesLoader(search: LibrarySearch) {
  if (demo()) return;
  const overview = await warm(overviewQuery);
  const games = libraryGames(overview?.runs ?? []);
  if (games.length) await warm(libraryQuery(libraryFilter(search, games)));
}

/** 登录方式先到，表单不会在出现之后再长出“使用第三方登录”一段。登录状态由页眉取。 */
export async function connectLoader() {
  await warm(authMetaQuery);
}
