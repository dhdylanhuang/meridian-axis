// Input: four relative-return features and a matured binary outcome per line.
// Output: means, scales, intercept and four slopes of the standardised L2 fit.
use std::io::{self, Read};

fn fit(input: &str) -> Option<Vec<f64>> {
    let rows: Vec<Vec<f64>> = input.lines().map(|line| {
        line.split_whitespace().map(str::parse).collect::<Result<_, _>>().ok()
    }).collect::<Option<_>>()?;
    if rows.len() < 60 || rows.len() > 252 ||
        rows.iter().any(|r| r.len() != 5 || !r.iter().all(|v| v.is_finite()) ||
                           (r[4] != 0.0 && r[4] != 1.0)) { return None; }
    let n = rows.len() as f64;
    let positives = rows.iter().map(|r| r[4]).sum::<f64>();
    if positives == 0.0 || positives == n { return None; }
    let mut means = [0.0; 4];
    let mut scales = [1.0; 4];
    for j in 0..4 {
        means[j] = rows.iter().map(|r| r[j]).sum::<f64>() / n;
        let variance = rows.iter().map(|r| (r[j]-means[j]).powi(2)).sum::<f64>() / n;
        if variance > 0.0 { scales[j] = variance.sqrt(); }
    }
    let design: Vec<[f64; 5]> = rows.iter().map(|r| {
        let mut x = [1.0; 5];
        for j in 0..4 { x[j+1] = (r[j]-means[j])/scales[j]; }
        x
    }).collect();
    let mut w = [0.0; 5];
    w[0] = (positives/(n-positives)).ln();
    // Standardised columns bound the mean logistic Hessian trace by 5/4.
    for _ in 0..10000 {
        let mut grad = w;
        grad[0] = 0.0;
        for (r,x) in rows.iter().zip(&design) {
            let z: f64 = w.iter().zip(x).map(|(a,b)| a*b).sum();
            let error = 1.0/(1.0+(-z).exp()) - r[4];
            for j in 0..5 { grad[j] += error*x[j]; }
        }
        if grad.iter().all(|g| g.abs()/n < 1e-7) {
            return Some(means.into_iter().chain(scales).chain(w).collect());
        }
        for j in 0..5 { w[j] -= 0.75*grad[j]/n; }
    }
    None
}
fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).expect("training input");
    match fit(&input) {
        Some(parameters) => println!("{}", parameters.iter().map(f64::to_string).collect::<Vec<_>>().join(" ")),
        None => std::process::exit(2),
    }
}
