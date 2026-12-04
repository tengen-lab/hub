-- 棋谱库按选手查对局，后手一侧也要能直接定位。
CREATE INDEX ladder_games_second ON ladder_games (second);
